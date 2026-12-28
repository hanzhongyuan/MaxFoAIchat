import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const { deployment, pinnedOrigin } = require('../desktop/deployment.cjs')
const { serverBook, serverOrigin } = require('../desktop/servers.cjs')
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

test('登录服务器只接受 HTTPS 根地址和域名端口，不把输入的账号、路径或缩写 IP 当作服务器', () => {
  assert.equal(serverOrigin('  CHAT.example.test:443/  '), 'https://chat.example.test')
  assert.equal(serverOrigin('HTTPS://chat.example.test:8443'), 'https://chat.example.test:8443')
  assert.equal(serverOrigin('192.0.2.10:443'), 'https://192.0.2.10')
  for (const bad of [undefined, 3, '', '//demo.test', 'http://a', 'https://demo.test/a', 'demo.test?x=1',
    'a#b', 'demo.test:0', 'demo.test:65536', 'user:password@demo.test', 'a b', 'a\\dir', '127.1',
    '0177.0.0.1', '0x7f000001', 'a'.repeat(301)]) assert.throws(() => serverOrigin(bad))
})

test('云端登录切换经核验再保存，重启选中上次地址，返回原服务或移除地址不动原资料', async t => {
  const base = mkdtempSync(join(tmpdir(), 'maxfo-address-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const primary = 'https://one.example.test'
  const other = 'https://one.example.test:8443'
  const installed = deployment(base, { maxfoCloudUrl: primary })
  const checked: string[] = []
  const open = () => serverBook(base, installed, async (url: string) => {
    checked.push(url)
    if (url !== other) throw new Error('private diagnostic')
    return true
  })
  assert.equal(serverBook(base, deployment(base, {})), undefined)
  assert.equal(serverBook(base, deployment(base, {}, primary)), undefined)
  const initial = open()
  const empty = { current: primary, primary, saved: [] }
  assert.deepEqual(initial.list(), empty)
  assert.deepEqual(await initial.prepare('ONE.example.test:443/'), { current: true })
  assert.match((await initial.prepare('user@one.example.test')).error, /HTTPS/)
  assert.deepEqual(checked, [])
  const failed = await initial.prepare('offline.example.test')
  assert.match(failed.error, /无法连接/)
  assert.doesNotMatch(failed.error, /private/)
  const next = await initial.prepare('one.example.test:8443/')
  assert.equal(open().target.home, installed.home)
  next.save()
  const second = open()
  assert.deepEqual(second.list(), { current: other, primary, saved: [other] })
  assert.notEqual(second.target.profile, installed.profile)
  assert.equal(second.target.home, serviceHome(base, other))
  assert.throws(() => second.forget(other))
  assert.throws(() => second.forget(primary))
  mkdirSync(second.target.home)
  const marker = join(second.target.home, 'device.id')
  writeFileSync(marker, 'unchanged')
  ;(await second.prepare(primary)).save()
  const back = open()
  assert.deepEqual(back.target, installed)
  ;(await back.prepare(other)).save()
  assert.deepEqual(checked, ['https://offline.example.test', other])
  open().recover()
  assert.equal(open().target.endpoint, primary)
  assert.deepEqual(open().forget(other).saved, [])
  assert.deepEqual(open().list(), empty)
  assert.equal(readFileSync(marker, 'utf8'), 'unchanged')
  const book = join(base, installed.appId + '-servers.json')
  writeFileSync(book, '{')
  assert.equal(open().target.endpoint, primary)
  writeFileSync(book, JSON.stringify({ version: 1, current: other, saved: ['http://bad'] }))
  assert.deepEqual(open().list(), empty)
})

test('新增服务器只发送公开功能查询，拒绝错误服务响应，已保存地址可离线切回', async t => {
  const base = mkdtempSync(join(tmpdir(), 'maxfo-check-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const installed = deployment(base, { maxfoCloudUrl: 'https://chat.example.test' })
  const book = serverBook(base, installed)
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    calls.push(url.href)
    assert.equal(init.redirect, 'manual')
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json' })
    assert.deepEqual(JSON.parse(String(init.body)), { action: 'auth.emailStatus', input: {} })
    return Response.json({ data: url.host === 'other.example.test' ? { enabled: false } : {} })
  })
  assert.match((await book.prepare('wrong.example.test')).error, /无法连接/)
  assert.equal(typeof (await book.prepare('other.example.test')).save, 'function')
  assert.deepEqual(calls, ['https://wrong.example.test/api/cloud', 'https://other.example.test/api/cloud'])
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
