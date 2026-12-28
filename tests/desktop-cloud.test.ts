import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const { deployment, pinnedOrigin } = require('../desktop/deployment.cjs')
const { serviceHome } = require('../desktop/host.cjs')
const { initialBounds, switchLayout } = require('../desktop/window.cjs')
const { bindBridge } = require('../desktop/policy.cjs')

test('云端安装包只接受 HTTPS 服务地址，拒绝把密钥、API 路径和明文协议写进包', () => {
  assert.equal(pinnedOrigin('https://CHAT.example.test:443/'), 'https://chat.example.test')
  assert.equal(pinnedOrigin('https://chat.example.test:8443'), 'https://chat.example.test:8443')
  for (const bad of [null, 42, '', 'example.test', 'http://localhost', 'http://example.test', 'https://x:0',
    'https://x:65536', 'https://x/path', 'https://x//', 'https://x#', 'https://x?', 'https://user@x',
    'https://user:pw@x', 'https://x?query=test', 'https://x:33#test', 'https://x..y', 'https://x\\y']) {
    assert.throws(() => pinnedOrigin(bad), /HTTPS/)
  }
})

test('云端窗口独立，设备沿用旧服务目录，固定地址优先于启动环境，普通包仍可单机使用', () => {
  const base = join('profiles', 'MaxFoAIchat')
  const url = 'https://CHAT.example.test:443/'
  const standalone = deployment(base, {})
  const configured = deployment(base, {}, url)
  const cloud = deployment(base, { maxfoCloudUrl: url }, 'https://other.example.test')
  const other = deployment(base, { maxfoCloudUrl: 'https://chat.example.test:8443' })
  assert.equal(standalone.home, join(base, 'data'))
  assert.equal(standalone.profile, base)
  assert.equal(standalone.appId, 'MaxFoAIchat')
  assert.equal(standalone.fixed, false)
  assert.equal(cloud.fixed, true)
  assert.equal(cloud.endpoint, 'https://chat.example.test')
  assert.equal(cloud.home, serviceHome(base, url))
  assert.equal(configured.home, cloud.home)
  assert.equal(configured.profile, cloud.profile)
  assert.equal(configured.appId, cloud.appId)
  assert.notEqual(cloud.profile, cloud.home)
  assert.notEqual(cloud.profile, standalone.profile)
  assert.notEqual(cloud.appId, standalone.appId)
  assert.notEqual(cloud.profile, other.profile)
  assert.notEqual(cloud.home, other.home)
  assert.notEqual(cloud.appId, other.appId)
  assert.throws(() => deployment(base, { maxfoCloudUrl: '' }, url), /HTTPS/)
  assert.throws(() => deployment(base, { maxfoCloudUrl: null }), /HTTPS/)
})

test('登录窗口保持居中 388×520，切换工作区时限于当前显示器，退出后恢复小窗', () => {
  assert.deepEqual(initialBounds(true), {
    width: 388, height: 520, minWidth: 320, minHeight: 380, useContentSize: true, center: true,
  })
  assert.deepEqual(initialBounds(false), { width: 1280, height: 840, minWidth: 620, minHeight: 540 })
  let w = 404, h = 559, centered = 0, maximized = false
  const win = {
    isDestroyed: () => false, isFullScreen: () => false, isMaximized: () => maximized,
    unmaximize: () => { maximized = false },
    getNormalBounds: () => ({ width: w, height: h }), getBounds: () => ({}),
    setMinimumSize: () => {}, getSize: () => [w, h], getContentSize: () => [w - 16, h - 39],
    setSize: (x: number, y: number) => { w = x; h = y },
    setContentSize: (x: number, y: number) => { w = x + 16; h = y + 39 },
    center: () => { centered++ },
  }
  const screen = { getDisplayMatching: () => ({ workAreaSize: { width: 1100, height: 720 } }) }
  const layout = switchLayout(win, screen)
  layout(false)
  assert.equal(centered, 0)
  layout(true)
  assert.deepEqual(win.getSize(), [1100, 720])
  win.setSize(900, 650)
  layout(true)
  assert.equal(centered, 1)
  maximized = true
  layout(false)
  assert.equal(maximized, false)
  assert.deepEqual(win.getContentSize(), [388, 520])
  layout(true)
  assert.deepEqual(win.getSize(), [900, 650])
  assert.equal(centered, 3)
})

test('窗口切换 IPC 只接受受信主框架的单个布尔值，不接受外部窗口、坐标或尺寸', async () => {
  const origin = 'http://127.0.0.1:4321'
  const frame = { url: origin + '/' }
  const win = { webContents: { mainFrame: frame }, isDestroyed: () => false }
  const event = { sender: win.webContents, senderFrame: frame }
  const calls = new Map<string, (...args: unknown[]) => Promise<void>>()
  const changes: boolean[] = []
  const detach = bindBridge({
    win, origin, layout: (active: boolean) => changes.push(active),
    ipcMain: {
      handle: (name: string, fn: (...args: unknown[]) => Promise<void>) => calls.set(name, fn),
      removeHandler: (name: string) => calls.delete(name),
    },
  })
  const change = calls.get('desktop:workspace')!
  await change(event, true)
  await change(event, false)
  await assert.rejects(change(event, 'true'), /窗口状态/)
  await assert.rejects(change(event, 388, 520), /参数/)
  await assert.rejects(change({ ...event, senderFrame: { ...frame } }, false), /未获授权/)
  frame.url = 'https://remote.example.test/'
  await assert.rejects(change(event, true), /未获授权/)
  assert.deepEqual(changes, [true, false])
  detach()
  assert.equal(calls.size, 0)
})

test('沙盒只在登录与主窗之间切换，模型初次配置和工作区共用一个主窗', () => {
  const changes: boolean[] = []
  let handler: () => void = () => assert.fail('未监听主窗')
  let page = '.auth-view'
  const frame = {}
  const root = {
    querySelector(selector: string) {
      if (selector === ':scope > .frame') return frame
      return selector.includes(page) ? {} : null
    },
  }
  class Observer {
    readonly sync: () => void
    constructor(sync: () => void) { this.sync = sync }
    disconnect() {}
    observe(node: object) { if (node === frame) handler = this.sync }
  }
  const electron = {
    ipcRenderer: {
      on() {},
      async invoke(channel: string, value: boolean) {
        assert.equal(channel, 'desktop:workspace')
        changes.push(value)
      },
    },
    contextBridge: { exposeInMainWorld() {} },
  }
  runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    process: { isMainFrame: true }, require: () => electron, MutationObserver: Observer,
    document: {
      addEventListener: (_event: string, fn: () => void) => fn(),
      querySelector: (selector: string) => selector === '#app' ? root : null,
    },
  })
  for (const next of ['.auth-view', '.model-onboarding', '.workspace', '.workspace', '.auth-view']) {
    page = next
    handler()
  }
  assert.deepEqual(changes, [false, true, false])
})
