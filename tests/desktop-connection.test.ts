import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { MaxfoDesktop } from '../desktop/bridge.d.ts'

const require = createRequire(import.meta.url)
const { connectionIndicator } = require('../desktop/connection.cjs')
const { desktopIcons } = require('../desktop/icon.cjs')
const { notices } = require('../desktop/notifications.cjs')
const { bindBridge } = require('../desktop/policy.cjs')

test('连接状态只收主框架的单个布尔值，重连回调不传 IPC 对象且可解除', async () => {
  const origin = 'http://127.0.0.1:48611'
  const mainFrame = { url: origin + '/' }
  const win = { webContents: { mainFrame }, isDestroyed: () => false }
  const event = { sender: win.webContents, senderFrame: mainFrame }
  const states: boolean[] = []
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>()
  const unbind = bindBridge({
    win, origin, connection: (state: boolean) => states.push(state),
    ipcMain: {
      handle: (name: string, fn: (...args: unknown[]) => Promise<void>) => handlers.set(name, fn),
      removeHandler: (name: string) => handlers.delete(name),
    },
  })
  const connection = handlers.get('desktop:connection')!
  for (const invalid of [null, 'false', 0, {}, [false]]) {
    await assert.rejects(connection(event, invalid), /连接状态无效/)
  }
  await assert.rejects(connection(event), /请求参数无效/)
  await assert.rejects(connection(event, true, false), /请求参数无效/)
  await assert.rejects(connection({ ...event, senderFrame: { ...mainFrame } }, true), /未获授权/)
  await assert.rejects(connection({ ...event, sender: {} }, true), /未获授权/)
  mainFrame.url = origin + '/other'
  await assert.rejects(connection(event, true), /未获授权/)
  mainFrame.url = origin + '/'
  assert.deepEqual(states, [])
  let bridge!: MaxfoDesktop
  const renderer = Object.assign(new EventEmitter(), {
    invoke: (name: string, ...args: unknown[]) => handlers.get(name)!(event, ...args),
  })
  runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    process: { isMainFrame: true },
    require: () => ({ ipcRenderer: renderer, contextBridge: {
      exposeInMainWorld(_name: string, api: MaxfoDesktop) { bridge = api },
    } }),
  })
  assert.throws(() => Reflect.apply(bridge.setConnection, null, ['false']), /连接状态无效/)
  assert.throws(() => Reflect.apply(bridge.setConnection, null, [false, true]), /连接状态无效/)
  assert.throws(() => Reflect.apply(bridge.onReconnect, null, [null]), /需要重连函数/)
  bridge.setConnection(false)
  bridge.setConnection(true)
  assert.deepEqual(states, [false, true])
  let attempts = 0
  const dispose = bridge.onReconnect((...args) => { assert.deepEqual(args, []); attempts++ })
  renderer.emit('desktop:reconnect', { sender: 'private' }, 'unused')
  dispose()
  dispose()
  renderer.emit('desktop:reconnect', {})
  assert.equal(attempts, 1)
  unbind()
  assert.equal(handlers.size, 0)
})

test('灰色 M 保留半透明边缘和渐变，原图像素不变，只生成一次', () => {
  const original = Buffer.from([0,0,0,0, 0,0,0,255, 0,80,0,128, 255,255,255,255])
  let conversions = 0
  const source = {
    isEmpty: () => false, getSize: () => ({ width: 2, height: 2 }), toBitmap: () => Buffer.from(original),
  }
  const icons = desktopIcons({
    createFromPath: () => source,
    createFromBitmap(pixels: Buffer, size: object) {
      conversions++
      assert.deepEqual(size, { width: 2, height: 2 })
      return { pixels, resize: (options: object) => options }
    },
  }, 'app')
  assert.equal(conversions, 0)
  assert.equal(icons.window, source)
  const grey = icons.offline
  assert.equal(grey, icons.offline)
  assert.equal(conversions, 2)
  assert.deepEqual(grey.overlay, { width: 16, height: 16, quality: 'best' })
  for (const image of [grey.window, grey.tray]) {
    assert.deepEqual([...image.pixels], [0,0,0,0, 77,77,77,255, 78,78,78,128, 255,255,255,255])
  }
  assert.deepEqual(icons.window.toBitmap(), original)
  assert.deepEqual(icons.tray.toBitmap(), original)
})

type Entry = {label: string, enabled?: boolean, click?: () => void}
function fixture(platform = 'win32') {
  const events: string[] = []
  let destroyed = false
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => destroyed,
    isVisible: () => false,
    isFocused: () => false,
    setIcon: (image: string) => events.push('window:' + image),
    setOverlayIcon: (image: string | null, description: string) => events.push('overlay:' + image + ':' + description),
    flashFrame: (state: boolean) => events.push('flash:' + state),
  })
  const tray = {
    isDestroyed: () => destroyed,
    setImage: (image: string) => events.push('tray:' + image),
    setToolTip(value: string) { this.tip = value },
    displayBalloon: () => events.push('balloon'),
    removeBalloon: () => events.push('dismiss'),
    tip: '', items: [] as Entry[],
  }
  let attached = false
  const notifications = notices(() => attached ? tray : undefined, () => win, () => 0, 'MaxFoAIchat · ' + 'x'.repeat(154))
  const connection = connectionIndicator({
    win, notifications, platform, reconnect: () => events.push('reconnect'),
    icons: { window: 'M', tray: 'M', offline: { window: 'grey', tray: 'grey', overlay: 'small' } },
  })
  function attach() {
    attached = true
    connection.attach(tray, (items: Entry[]) => { tray.items = items })
  }
  return { win, tray, events, notifications, connection, attach, destroy() { destroyed = true } }
}

test('先于托盘断线时沿用灰色 M，窗口重现时补任务栏角标，恢复原图与未读待办', () => {
  const { win, tray, events, notifications, connection, attach, destroy } = fixture()
  notifications.update(3, 110, true)
  connection.update(false)
  connection.update(false)
  assert.equal(connection.trayIcon(), 'grey')
  attach()
  assert.equal(tray.items[0].enabled, false)
  assert.match(tray.items[0].label, /离线/)
  assert.equal(tray.items[1].label, '立即重连')
  assert.match(tray.tip, /离线 · 3 条未读 · 99\+ 项待办$/)
  assert.ok(tray.tip.length <= 127)
  const offline = 'overlay:small:协作服务器离线'
  assert.deepEqual(events, ['window:grey', offline])
  win.emit('show')
  win.emit('restore')
  tray.items[1].click!()
  assert.deepEqual(events.splice(2), [offline, offline, 'reconnect'])
  notifications.update(5, 110, true)
  assert.match(tray.tip, /离线 · 5 条未读 · 99\+ 项待办$/)
  assert.equal(events.at(-1), 'balloon')
  connection.update(true)
  connection.update(true)
  win.emit('show')
  assert.equal(connection.trayIcon(), 'M')
  assert.match(tray.tip, /已连接 · 5 条未读 · 99\+ 项待办$/)
  assert.match(tray.items[0].label, /已连接/)
  assert.deepEqual(events.splice(0), ['window:grey', offline, 'balloon', 'window:M', 'tray:M', 'overlay:null:'])
  connection.update(false)
  assert.deepEqual(events.splice(0), ['window:grey', 'tray:grey', offline])
  notifications.update(0, 0, false)
  assert.match(tray.tip, /离线$/)
  assert.doesNotMatch(tray.tip, /未读|待办/)
  assert.deepEqual(events.splice(0), ['dismiss', 'flash:false'])
  destroy()
  connection.update(true)
  win.emit('show')
  assert.deepEqual(events, [])
})

test('首次确定在线不重复设置图标，无 Windows 任务栏时不调用角标接口', () => {
  const { tray, events, connection, attach } = fixture('linux')
  attach()
  assert.match(tray.tip, /正在连接$/)
  connection.update(true)
  assert.match(tray.tip, /已连接$/)
  assert.deepEqual(events, [])
  connection.update(false)
  connection.update(true)
  assert.deepEqual(events, ['window:grey', 'tray:grey', 'window:M', 'tray:M'])
})
