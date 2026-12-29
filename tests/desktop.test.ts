import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const { serviceHome, checkVersion, vaultKey, environment, readyOrigin, launchHost } = require('../desktop/host.cjs')
const { requestPolicy, secureSession, secureWindow, bindBridge, prepareQuit } = require('../desktop/policy.cjs')
const { desktopIcons } = require('../desktop/icon.cjs')
const { notices } = require('../desktop/notifications.cjs')
const { parseChannel, candidate, checkUpdate } = require('../desktop/updates.cjs')
const origin = 'http://127.0.0.1:54321'
const key = Buffer.alloc(32, 123).toString('base64')

function fixture(t: TestContext) {
  const base = realpathSync(tmpdir())
  const dir = mkdtempSync(join(base, 'maxfo-desktop-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), base)
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  return dir
}

test('P04 设备凭据留给系统保管，缺失或解锁失败不能静默更换', t => {
  const home = fixture(t)
  const storage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'basic_text',
    // A fake system vault, no production keyring or desktop account is accessed.
    encryptString: (v: string) => Buffer.from(v, 'base64'),
    decryptString: (v: Buffer) => v.toString('base64'),
  }
  assert.throws(() => vaultKey(home, storage, 'linux'), /凭据服务/)
  assert.throws(() => vaultKey(home, { isEncryptionAvailable: () => false }, 'win32'), /凭据服务/)
  const wrapped = join(home, 'desktop.vault')
  assert.equal(existsSync(wrapped), false)
  const key = vaultKey(home, storage, 'win32')
  assert.equal(Buffer.from(key, 'base64').length, 32)
  assert.equal(vaultKey(home, storage, 'win32'), key)
  assert.equal(readFileSync(wrapped).includes(key), false)
  writeFileSync(wrapped, 'bad key')
  assert.throws(() => vaultKey(home, storage, 'win32'), /不可读/)
  assert.equal(readFileSync(wrapped, 'utf8'), 'bad key')
  const orphan = fixture(t)
  writeFileSync(join(orphan, 'device.id'), 'old-device')
  assert.throws(() => vaultKey(orphan, storage, 'win32'), /缺失/)
  assert.equal(existsSync(join(orphan, 'desktop.vault')), false)
})

test('独立宿主只接收允许的环境变量，拒绝伪造就绪地址', () => {
  const env = environment({
    MAXFO_SECRET: 'old', MAXFO_VAULT_KEY: 'old', NODE_OPTIONS: 'unexpected', PATH: '/local',
    PRIVATE_TOKEN: 'never', MAXFO_CLOUD_URL: 'https://cloud.example.invalid', MAXFO_VECTORS_FILE: 'C:/test/vectors.bin',
  }, '/data', 'new', key)
  assert.deepEqual(env, {
    PATH: '/local', MAXFO_CLOUD_URL: 'https://cloud.example.invalid', MAXFO_VECTORS_FILE: 'C:/test/vectors.bin',
    MAXFO_SECRET: 'new', MAXFO_VAULT_KEY: key, MAXFO_PORT: '0', MAXFO_HOME: '/data',
  })
  assert.equal(readyOrigin('startup delay'), undefined)
  assert.equal(readyOrigin(JSON.stringify({ type: 'status', url: origin })), undefined)
  assert.equal(readyOrigin(JSON.stringify({ type: 'ready', url: origin + '/' })), origin)
  for (const url of ['file:///C:/tmp', 'http://localhost:9021', origin + '/api', origin + '#hash',
    'http://127.0.0.1:80', 'http://127.0.0.1:65536', origin + '@example.org', 'http://127.0.0.2:1234']) {
    assert.throws(() => readyOrigin(JSON.stringify({ type: 'ready', url })))
  }
})

test('协作服务地址分区，旧程序和写坏的升级标记不能直接打开新版数据', t => {
  const profile = fixture(t)
  const first = serviceHome(profile, 'https://one.example.invalid/room')
  assert.equal(serviceHome(profile, 'https://ONE.example.invalid:443/room/'), first)
  assert.notEqual(serviceHome(profile, 'https://two.example.invalid/room'), first)
  assert.notEqual(serviceHome(profile, undefined), first)
  assert.throws(() => serviceHome(profile, 'http://example.invalid'))
  assert.throws(() => serviceHome(profile, 'https://token@example.invalid'))
  checkVersion(profile, '1.0.0')
  checkVersion(profile, '1.0.0')
  checkVersion(profile, '1.1.0')
  assert.throws(() => checkVersion(profile, '1.0.0'), /兼容/)
  writeFileSync(join(profile, 'versions', '1.1.0'), '')
  assert.throws(() => checkVersion(profile, '1.2.0'), /兼容/)
})

test('授权标头只注入指定 HTTP 服务，重定向、文件和跨来源请求不会带走凭据', () => {
  const req = (url: string, method = 'GET', resourceType = 'xhr') => requestPolicy({
    url, method, resourceType, requestHeaders: { 'x-maxfo-secret': 'forged', Accept: 'application/json' },
  }, origin, 'real')
  assert.deepEqual(req(origin + '/api', 'POST').requestHeaders, {
    'X-Maxfo-Secret': 'real', Accept: 'application/json',
  })
  assert.ok(req(origin + '/', 'GET', 'mainFrame').requestHeaders)
  assert.ok(req(origin + '/assets/index.js').requestHeaders)
  assert.deepEqual(req('blob:' + origin + '/asset'), {})
  assert.deepEqual(req('data:image/png;base64,AA=='), {})
  for (const url of [origin + '@example.org', 'https://127.0.0.1:54321/', 'http://127.0.0.1:54320/',
    'http://127.0.0.1:54321.evil/', 'blob:http://127.0.0.1:54320/asset', 'file:///folder/app.ini',
    'https://example.org', 'data:text/html,markup', 'http://foo:bar@127.0.0.1:54321']) {
    assert.deepEqual(req(url), { cancel: true })
  }
  assert.equal(req(origin + '/api', 'GET', 'mainFrame').cancel, true)
  assert.equal(req(origin + '/', 'GET', 'subFrame').cancel, true)
  assert.equal(req(origin + '/asset', 'POST').cancel, true)
})

test('主窗口禁止新页面和网页权限，只有本来源 blob 能进入另存为', () => {
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler(fn: () => unknown) { assert.deepEqual(fn(), { action: 'deny' }) },
  })
  secureWindow({ webContents: contents })
  for (const name of ['will-attach-webview', 'will-redirect', 'will-navigate', 'will-frame-navigate']) {
    let denied = false
    contents.emit(name, { preventDefault() { denied = true } })
    assert.equal(denied, true)
  }
  const local = Object.assign(new EventEmitter(), {
    setPermissionCheckHandler(fn: () => boolean) { assert.equal(fn(), false) },
    setDevicePermissionHandler(fn: () => boolean) { assert.equal(fn(), false) },
    setPermissionRequestHandler(fn: (w: null, p: string, done: (ok: boolean) => void) => void) {
      fn(null, 'camera', ok => assert.equal(ok, false))
    },
    webRequest: {
      onBeforeRequest(fn: (req: {url:string}, done: (result: {cancel:boolean}) => void) => void) {
        fn({ url: origin + '/' }, result => assert.equal(result.cancel, false))
        fn({ url: 'https://other.invalid/' }, result => assert.equal(result.cancel, true))
      },
      onBeforeSendHeaders() {},
    },
  })
  secureSession(local, origin, 'key')
  function download(url: string) {
    let result = 'silent'
    local.emit('will-download', { preventDefault() { result = 'deny' } }, {
      getURL: () => url, setSaveDialogOptions() { result = 'ask' },
    })
    return result
  }
  assert.equal(download('blob:' + origin + '/1234'), 'ask')
  assert.equal(download('blob:https://example.org/1234'), 'deny')
  assert.equal(download(origin + '/assets/binary'), 'deny')
})

test('桥只接受当前主窗口、固定参数和本机选择，不把 IPC 对象暴露给页面', async () => {
  const calls = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const frame = { url: origin + '/' }
  const win = { isDestroyed: () => false, isFocused: () => true, webContents: { mainFrame: frame } }
  const event = { sender: win.webContents, senderFrame: frame }
  const app = { isPackaged: false }
  const chosen = join(tmpdir(), 'report.txt')
  let selection = chosen
  const detach = bindBridge({
    app, win, origin,
    ipcMain: {
      handle(name: string, fn: (...args: unknown[]) => Promise<unknown>) { calls.set(name, fn) },
      removeHandler(name: string) { calls.delete(name) },
    },
    dialog: { showOpenDialog: async () => ({ canceled: selection === '', filePaths: [selection] }) },
  })
  const pick = calls.get('desktop:choose-file')!
  assert.equal(await pick(event), chosen)
  await assert.rejects(pick(event, 'additional argument'), /参数无效/)
  await assert.rejects(pick({ ...event, senderFrame: { ...frame } }), /未获授权/)
  await assert.rejects(pick({ ...event, sender: {} }), /未获授权/)
  selection = ''
  assert.equal(await pick(event), null)
  selection = '//remote/sensitive'
  await assert.rejects(pick(event), /本机路径/)
  await assert.rejects(calls.get('desktop:set-auto-start')!(event, 'yes'), /设置/)
  await assert.rejects(calls.get('desktop:set-auto-start')!(event, true), /安装桌面客户端/)
  frame.url = 'https://example.org'
  await assert.rejects(pick(event), /未获授权/)

  const exposed: string[] = []
  runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    process: { isMainFrame: true },
    require: (name: string) => {
      assert.equal(name, 'electron')
      return {
        ipcRenderer: { on() {} },
        contextBridge: {
          exposeInMainWorld(name: string, api: object) {
            assert.equal(name, 'maxfoDesktop')
            exposed.push(...Object.keys(api))
          },
        },
      }
    },
  })
  assert.deepEqual(exposed.sort(), ['chooseFile', 'chooseFolder', 'forgetServer', 'getAutoStart', 'getServers',
    'hideToTray', 'onBeforeQuit', 'quit', 'setAutoStart', 'setBadge', 'switchServer'])
  frame.url = origin + '/'
  await assert.rejects(calls.get('desktop:badge')!(event, 'message body', 1, true), /通知参数/)
  detach()
  assert.equal(calls.size, 0)
})

test('托盘只接收数字，通知受开关、前台状态与频率约束，退出账号清零', () => {
  let clock = 0
  let focused = false
  let count = 0
  let cleared = 0
  let tip = ''
  let dockBadge = ''
  let bounced = 0
  const tray = {
    isDestroyed: () => false, setToolTip: (value: string) => { tip = value },
    displayBalloon: () => count++, removeBalloon: () => cleared++,
  }
  const win = { isFocused: () => focused, isDestroyed: () => false, isVisible: () => false, flashFrame() {} }
  const dock = { setBadge: (value: string) => { dockBadge = value }, bounce: () => { bounced++ } }
  const badge = notices(() => tray, () => win, () => clock, undefined, dock)
  badge.update(7, 3, true)
  assert.equal(count, 0)
  assert.equal(dockBadge, '10')
  badge.update(8, 4, true)
  badge.update(9, 4, true)
  assert.equal(count, 1)
  assert.equal(bounced, 1)
  assert.equal(dockBadge, '13')
  assert.match(tip, /9 条未读 · 4 项待办/)
  clock += 16000
  focused = true
  badge.update(10, 4, true)
  assert.equal(count, 1)
  assert.equal(bounced, 1)
  badge.update(0, 0, false)
  assert.equal(cleared, 1)
  assert.equal(dockBadge, '')
  assert.doesNotMatch(tip, /未读/)
})

test('退出前只接受当前窗口本次持久化的回应，漏回也有明确超时', async () => {
  const ipc = new EventEmitter()
  const mainFrame = { url: origin + '/' }
  const sent: string[] = []
  const webContents = { mainFrame, send(channel: string, token: string) {
    assert.equal(channel, 'desktop:prepare-quit')
    sent.push(token)
  } }
  const win = { webContents, isDestroyed: () => false }
  const prepare = prepareQuit(win, ipc, origin, 1000)
  const event = { sender: webContents, senderFrame: mainFrame }
  ipc.emit('desktop:quit-ready', { ...event, sender: {} }, sent[0], false)
  ipc.emit('desktop:quit-ready', event, 'stale', false)
  ipc.emit('desktop:quit-ready', event, sent[0], true)
  assert.equal(await prepare, true)
  const next = prepareQuit(win, ipc, origin, 25)
  ipc.emit('desktop:quit-ready', event, sent[0], true)
  assert.equal(await next, false)
  assert.equal(ipc.listenerCount('desktop:quit-ready'), 0)
})

test('真实独立子进程解析分段就绪响应，退出请求可重入并等待持久化完成', async t => {
  const root = fixture(t)
  const work = join(root, 'src', 'host')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  writeFileSync(join(work, 'main.ts'), [
    "import { DatabaseSync } from 'node:sqlite'",
    "import { writeFileSync } from 'node:fs'",
    "const db = new DatabaseSync(':memory:')",
    "if (process.env.MAXFO_PORT !== '0' || process.env.MAXFO_SECRET?.length !== 43) process.exit(1)",
    'const address: string = ' + JSON.stringify(origin),
    "process.stdout.write('starting\\n{\"type\":\"re')",
    "setTimeout(() => console.log('ady\",\"url\":\"' + address + '\"}'), 10)",
    "process.on('message', (msg: {type: string}) => { if (msg.type === 'shutdown') {",
    "  db.close(); writeFileSync('closed', 'done', {flag:'wx'}); process.disconnect()",
    '} })',
  ].join('\n'))
  const service = launchHost({ root, home: root, key, startupMs: 10000, stopMs: 2000 })
  try {
    const ready = await service.ready
    assert.equal(ready.origin, origin)
    assert.equal(ready.secret.length, 43)
    assert.equal(service.close(), service.close())
    assert.equal((await service.close()).code, 0)
    assert.equal(readFileSync(join(root, 'closed'), 'utf8'), 'done')
  } finally { await service.close() }
})

test('服务异常退出和启动超时不会被当作成功', async t => {
  const root = fixture(t)
  const work = join(root, 'src', 'host')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(work, 'main.ts'), 'process.exit(42)')
  const failed = launchHost({ root, home: root, key })
  await assert.rejects(failed.ready, /提前退出/)
  assert.equal((await failed.close()).code, 42)
  writeFileSync(join(work, 'main.ts'), 'setInterval(()=>{}, 1000)')
  const stalled = launchHost({ root, home: root, key, startupMs: 100, stopMs: 50 })
  await assert.rejects(stalled.ready, /超时/)
  assert.notEqual((await stalled.close()).code, 0)
})

test('窗口、托盘和桌面图标使用深色 M 原件，缺少图片不能退回默认图标', () => {
  const sources = [
    ['ui/public/mark-48.png', '716819af6cc0b31a4f45be9650d8c6f9df2dc3882bdbaf2054370f3a605486f9'],
    ['ui/public/mark-256.png', 'dcd0b1aea10aed0e61a2564d92ee7c48751efba846f13ddf67ef3f7a7218ef4e'],
    ['desktop/MaxFoAI.ico', '3890bbbd9fe52267a51bd6d02a6024e3bce8589137bd7f22c9edf26a652a36a8'],
    ['desktop/MaxFoAI.icns', '864fe342dfc7165f0f8c7cfa62757f54547cc9d8a0ef3d60a5151f5bd6061924'],
  ]
  for (const [name, sha] of sources) {
    const data = readFileSync(join(import.meta.dirname, '..', name))
    assert.equal(createHash('sha256').update(data).digest('hex'), sha, name)
  }
  assert.throws(() => desktopIcons({ createFromPath: () => ({ isEmpty: () => true }) }, 'app'), /应用图标/)
  const resized = desktopIcons({
    createFromPath: (path: string) => ({
      path, isEmpty: () => false,
      resize: (size: { width: number, height: number }) => ({ path, size, isEmpty: () => false }),
    }),
  }, 'app', 'darwin')
  assert.deepEqual(resized.tray.size, { width: 18, height: 18 })
})

test('Windows 主图标覆盖旧帧，应用与安装器保留相同的多尺寸图标', {
  skip: process.platform !== 'win32' || !existsSync(join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')),
}, t => {
  const root = fixture(t)
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const icon = join(root, 'mark.ico')
  const tool = join(root, 'Brand.exe')
  const target = join(root, 'MaxFoAIchat.exe')
  const run = (file: string, args: string[]) => {
    const result = spawnSync(file, args, { windowsHide: true, cwd: root, encoding: 'utf8', timeout: 20_000 })
    assert.equal(result.status, 0, String(result.error ?? '') + result.stdout + result.stderr)
  }
  // Give the temporary target a distinctive 16 px RT_ICON. Never launch the target.
  const old = Buffer.alloc(22 + 40 + 16 * 16 * 4 + 16 * 4)
  old.set([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0])
  old.writeUInt32LE(old.length - 22, 14)
  old.writeUInt32LE(22, 18)
  old.set([40, 0, 0, 0, 16, 0, 0, 0, 32, 0, 0, 0, 1, 0, 32, 0], 22)
  old.fill(Buffer.from([37, 63, 109, 255]), 62, 62 + 16 * 16 * 4)
  const compile = (path: string) => run(compiler, ['/nologo', '/platform:x64', '/codepage:65001',
    '/out:' + path, '/win32icon:' + icon, require.resolve('../ops/desktop/Brand.cs')])
  writeFileSync(icon, old)
  compile(target)
  assert.ok(readFileSync(target).includes(old.subarray(22)))
  const current = readFileSync(join(import.meta.dirname, '../desktop/MaxFoAI.ico'))
  writeFileSync(icon, current)
  compile(tool)
  run(tool, [target, icon])
  const app = readFileSync(target)
  const installerIcon = readFileSync(tool)
  assert.ok(!app.includes(old.subarray(22)))
  run(tool, [target, icon])
  assert.deepEqual(readFileSync(target), app)
  const sizes = []
  for (let i = 0; i < current.readUInt16LE(4); i++) {
    const entry = 6 + i * 16
    const offset = current.readUInt32LE(entry + 12)
    const frame = current.subarray(offset, offset + current.readUInt32LE(entry + 8))
    assert.ok(frame.length && app.includes(frame) && installerIcon.includes(frame))
    sizes.push(current[entry] || 256)
  }
  assert.deepEqual(sizes, [16, 20, 24, 28, 32, 36, 40, 44, 48, 60, 64, 72, 80, 96, 128, 256])
})

test('桌面入口单实例唤回、收起提示和退出存盘失败时回到窗口', async t => {
  const root = fixture(t)
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist', 'index.html'), 'fixture')
  const load = createRequire(new URL('../desktop/main.cjs', import.meta.url))
  const ipcMain = Object.assign(new EventEmitter(), { handle() {}, removeHandler() {} })
  let save = false, closed = 0, quit = 0, prompts = 0, open = false, disposed = false
  let tray: Tray | undefined
  let win: WindowDouble | undefined
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false, getAppPath: () => root, enableSandbox() {}, setName() {}, setAppUserModelId() {}, setPath() {},
    whenReady: async () => {}, requestSingleInstanceLock: () => true, quit: () => { quit++ },
  })
  class Tray extends EventEmitter {
    constructor(icon: { path: string }) {
      super()
      assert.equal(icon.path, join(root, 'dist', 'mark-48.png'))
      tray = this
    }
    setToolTip() {}
    setContextMenu() {}
    isDestroyed() { return disposed }
    destroy() { disposed = true }
  }
  class WindowDouble extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: origin + '/' }, setWindowOpenHandler() {},
      send: (channel: string, id: string) => {
        if (channel !== 'desktop:prepare-quit') return
        const event = { sender: this.webContents, senderFrame: this.webContents.mainFrame }
        ipcMain.emit('desktop:quit-ready', event, id, save)
      },
    })
    constructor(options: { show: boolean, icon: { path: string }, webPreferences: Record<string, unknown> }) {
      super()
      assert.equal(options.icon.path, join(root, 'dist', 'mark-256.png'))
      assert.equal(options.show, false)
      assert.equal(options.webPreferences.sandbox, true)
      assert.equal(options.webPreferences.contextIsolation, true)
      assert.equal(options.webPreferences.nodeIntegration, false)
      win = this
    }
    isMinimized() { return false }
    isDestroyed() { return disposed }
    async loadURL(url: string) { assert.equal(url, origin + '/') }
    focus() {}
    flashFrame() {}
    setEnabled() {}
    hide() { open = false }
    show() { open = true }
    destroy() {}
  }
  const electron = {
    app, ipcMain, Tray, BrowserWindow: WindowDouble,
    dialog: { showMessageBoxSync: () => { prompts++; return 0 }, showErrorBox: () => assert.fail('boot failed') },
    nativeImage: { createFromPath: (path: string) => ({ path, isEmpty: () => false }) },
    Menu: { buildFromTemplate: (value: unknown) => value, setApplicationMenu() {} },
    session: { fromPartition: () => ({
      async setProxy() {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDevicePermissionHandler() {},
      webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {} }, on() {},
    }) },
  }
  const host = {
    serviceHome, vaultKey: () => key,
    launchHost: () => ({
      ready: Promise.resolve({ origin, secret: 'test' }), exited: new Promise(() => {}),
      async close() { closed++; return { code: 0 } },
    }),
  }
  runInNewContext(readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8'), {
    require: (name: string) => name === 'electron' ? electron : name === './host.cjs' ? host : load(name),
    process: { env: { LOCALAPPDATA: root }, argv: [] },
  })
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  await settle()
  assert.ok(win && tray && open)
  let prevented = 0
  const event = { preventDefault() { prevented++ } }
  win.emit('close', event)
  assert.equal(open, false)
  app.emit('second-instance')
  assert.equal(open, true)
  win.emit('close', event)
  assert.equal(prompts, 1)
  assert.equal(prevented, 2)
  tray.emit('click')
  assert.equal(open, true)
  app.emit('before-quit', event)
  await settle()
  assert.equal(prompts, 2)
  assert.equal(quit, 0)
  assert.equal(closed, 0)
  save = true
  app.emit('before-quit', event)
  await settle()
  assert.equal(disposed, true)
  assert.equal(closed, 1)
  assert.equal(quit, 1)
})

test('Windows 安装器仅校验模式核实嵌入内容，错误的包摘要和缺件必须失败', {
  skip: process.platform !== 'win32' || !existsSync(join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')),
}, t => {
  const root = fixture(t)
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  function run(file: string, args: string[], status = 0) {
    const result = spawnSync(file, args, { windowsHide: true, cwd: root, encoding: 'utf8', timeout: 20_000 })
    assert.equal(result.status, status, String(result.error ?? '') + result.stdout + result.stderr)
  }
  const flags = ['/nologo', '/platform:x64', '/codepage:65001', '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll']
  const zip = join(root, 'zip.exe')
  run(compiler, [...flags, '/out:' + zip, require.resolve('../ops/desktop/Compress.cs')])
  const worker = 'resources/app/runtime/MaxFoWorker.exe'
  const stamp = 'resources/app/runtime/MaxFoWorker.sha256'
  function verify(name: string, status: number, options: {
    missing?: string, empty?: string, tamper?: boolean, mismatch?: boolean
  } = {}) {
    const testApp = join(root, 'app-' + name)
    for (const path of ['MaxFoAIchat.exe', 'MaxFoAIchat.ico', 'resources/app/desktop/main.cjs',
      'resources/app/desktop/preload.cjs', 'resources/app/src/host/main.ts', 'resources/app/dist/index.html',
      'resources/app/runtime/node.exe', 'resources/app/runtime/node.sha256', 'resources/app/runtime/LICENSE',
      'resources/app/src/kernel/rpc/launcher.ts', 'resources/app/src/kernel/rpc/worker-job.ts', worker, stamp,
      'resources/app/package.json']) {
      if (path === options.missing) continue
      const file = join(testApp, path)
      mkdirSync(dirname(file), { recursive: true })
      const content = path === stamp
        ? createHash('sha256').update(options.mismatch ? 'old worker' : 'test').digest('hex') + '\n'
        : path.endsWith('.json') ? '{}' : 'test'
      writeFileSync(file, path === options.empty ? '' : content)
    }
    const archive = join(root, name + '.zip')
    run(zip, [testApp, archive])
    const hash = options.tamper ? '0'.repeat(64) : createHash('sha256').update(readFileSync(archive)).digest('hex')
    const build = join(root, name + '.cs')
    writeFileSync(build, 'internal static class Build { public const string Digest = "' + hash + '"; public const string Version = "0.1.0"; }')
    const binary = join(root, name + '.exe')
    run(compiler, [...flags, '/target:winexe', '/win32manifest:' + require.resolve('../ops/desktop/setup.manifest'),
      '/r:System.Windows.Forms.dll', '/out:' + binary,
      '/resource:' + archive + ',Payload.zip', require.resolve('../ops/desktop/Setup.cs'), build])
    run(binary, ['--verify'], status)
  }
  verify('missing', 1, { missing: 'resources/app/package.json' })
  verify('missingRuntime', 1, { missing: 'resources/app/runtime/node.exe' })
  verify('emptyRuntime', 1, { empty: 'resources/app/runtime/node.exe' })
  verify('missingWorker', 1, { missing: worker })
  verify('missingWorkerStamp', 1, { missing: stamp })
  verify('missingWorkerLauncher', 1, { missing: 'resources/app/src/kernel/rpc/worker-job.ts' })
  verify('emptyWorker', 1, { empty: worker })
  verify('workerMismatch', 1, { mismatch: true })
  verify('invalid', 1, { tamper: true })
  verify('valid', 0)
})

test('未配可信发布源时不联网，版本和格式核验失败时不提供下载', async t => {
  const profile = fixture(t)
  const target = { path: 'MaxFoAIchat-win-x64-Setup.exe', length: 10,
    hashes: { sha256: '0'.repeat(64) }, custom: { version: '1.2.0', platform: 'win32-x64', format: 1 } }
  const macTarget = { path: 'MaxFoAIchat-darwin-arm64.dmg', length: 10,
    hashes: { sha256: '0'.repeat(64) }, custom: { version: '1.2.0', platform: 'darwin-arm64', format: 1 } }
  assert.equal(await checkUpdate(null, profile, '1.0.0', () => assert.fail('no updater expected'), 'win32-x64'), null)
  assert.throws(() => parseChannel('http://example.invalid', Buffer.from('{}')), /HTTPS/)
  assert.throws(() => parseChannel('https://example.invalid', Buffer.from('{}')), /TUF/)
  assert.equal(candidate(target, '1.2.0', 'win32-x64'), null)
  assert.equal(candidate(target, '1.3.0', 'win32-x64'), null)
  assert.equal(candidate(target, '1.1.0', 'win32-x64'), target)
  assert.equal(candidate(macTarget, '1.1.0', 'darwin-arm64'), macTarget)
  assert.throws(() => candidate(target, '1.1.0', 'darwin-arm64'))
  assert.throws(() => candidate(macTarget, '1.1.0', 'darwin-x64'))
  assert.throws(() => candidate({ ...target, custom: { ...target.custom, format: 2 } }, '1.1.0', 'win32-x64'))
  assert.throws(() => candidate({ ...target, path: 'another.exe' }, '1.1.0', 'win32-x64'))
})

test('P26 用离线 TUF 仓库验证已签更新，下载前复查，拒绝损坏文件和无效元数据', async t => {
  // Sign disposable fixture metadata through the same TUF model library used by the updater.
  const { Root, Metadata, Key, Signature, Timestamp, MetaFile, Targets, Snapshot, TargetFile } =
    createRequire(require.resolve('tuf-js'))('@tufjs/models')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keyID = 'fixture-only'
  const metadata = { version: 1, specVersion: '1.0.31', expires: new Date(Date.now() + 3600000).toISOString() }
  const root = new Root({ ...metadata, consistentSnapshot: false })
  for (const role of ['root', 'timestamp', 'snapshot', 'targets']) {
    root.addKey(new Key({ keyID, keyType: 'ed25519', scheme: 'ed25519',
      keyVal: { public: publicKey.export({ type: 'spki', format: 'pem' }) } }), role)
  }
  function signed(body: unknown): Buffer {
    const doc = new Metadata(body)
    doc.sign((bytes: Buffer) => new Signature({ keyID, sig: sign(null, bytes, privateKey).toString('hex') }))
    return Buffer.from(JSON.stringify(doc.toJSON()))
  }
  const hashes = (bytes: Buffer) => ({ sha256: createHash('sha256').update(bytes).digest('hex') })
  const info = (bytes: Buffer) => new MetaFile({ version: 1, hashes: hashes(bytes), length: bytes.length })
  const content = Buffer.from('non-executable fixture')
  const target = new TargetFile({
    path: 'MaxFoAIchat-win-x64-Setup.exe', length: content.length, hashes: hashes(content),
    unrecognizedFields: { custom: { platform: 'win32-x64', version: '1.1.0', format: 1 } },
  })
  const targets = signed(new Targets({ ...metadata, targets: { [target.path]: target } }))
  const snapshot = signed(new Snapshot({ ...metadata, meta: { 'targets.json': info(targets) } }))
  const timestamp = signed(new Timestamp({ ...metadata, snapshotMeta: info(snapshot) }))
  const channel = parseChannel('https://fixture.invalid', signed(root))
  const files = new Map([
    ['/metadata/timestamp.json', timestamp], ['/metadata/snapshot.json', snapshot],
    ['/metadata/targets.json', targets], ['/targets/' + target.path, content],
  ])
  let checks = 0
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const request = new URL(input)
    assert.equal(request.origin, 'https://fixture.invalid')
    if (request.pathname === '/metadata/timestamp.json') checks++
    const data = files.get(request.pathname)
    return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 })
  })
  const profile = fixture(t)
  const offer = await checkUpdate(channel, profile, '1.0.0', undefined, 'win32-x64')
  assert.equal(offer.version, '1.1.0')
  const output = join(profile, 'setup.exe')
  await offer.save(output)
  assert.equal(checks, 2)
  assert.deepEqual(readFileSync(output), content)
  await assert.rejects(offer.save(output), /占用/)
  files.set('/targets/' + target.path, Buffer.alloc(content.length))
  await assert.rejects(offer.save(join(profile, 'bad.exe')))
  assert.equal(existsSync(join(profile, 'bad.exe')), false)
  const changed = JSON.parse(timestamp.toString())
  changed.signed.version++
  files.set('/metadata/timestamp.json', Buffer.from(JSON.stringify(changed)))
  await assert.rejects(checkUpdate(channel, profile, '1.0.0', undefined, 'win32-x64'))
  files.set('/metadata/timestamp.json', signed(new Timestamp({
    ...metadata, version: 2, expires: new Date(Date.now() - 86400000).toISOString(), snapshotMeta: info(snapshot),
  })))
  await assert.rejects(checkUpdate(channel, profile, '1.0.0', undefined, 'win32-x64'), /expired/i)
})

test('P26 macOS 离线 TUF 仓库验证 DMG 更新并拒绝非 DMG 保存路径', async t => {
  const { Root, Metadata, Key, Signature, Timestamp, MetaFile, Targets, Snapshot, TargetFile } =
    createRequire(require.resolve('tuf-js'))('@tufjs/models')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keyID = 'fixture-mac'
  const metadata = { version: 1, specVersion: '1.0.31', expires: new Date(Date.now() + 3600000).toISOString() }
  const root = new Root({ ...metadata, consistentSnapshot: false })
  for (const role of ['root', 'timestamp', 'snapshot', 'targets']) {
    root.addKey(new Key({ keyID, keyType: 'ed25519', scheme: 'ed25519',
      keyVal: { public: publicKey.export({ type: 'spki', format: 'pem' }) } }), role)
  }
  function signed(body: unknown): Buffer {
    const doc = new Metadata(body)
    doc.sign((bytes: Buffer) => new Signature({ keyID, sig: sign(null, bytes, privateKey).toString('hex') }))
    return Buffer.from(JSON.stringify(doc.toJSON()))
  }
  const hashes = (bytes: Buffer) => ({ sha256: createHash('sha256').update(bytes).digest('hex') })
  const info = (bytes: Buffer) => new MetaFile({ version: 1, hashes: hashes(bytes), length: bytes.length })
  const content = Buffer.from('dmg fixture')
  const target = new TargetFile({
    path: 'MaxFoAIchat-darwin-arm64.dmg', length: content.length, hashes: hashes(content),
    unrecognizedFields: { custom: { platform: 'darwin-arm64', version: '1.2.0', format: 1 } },
  })
  const targets = signed(new Targets({ ...metadata, targets: { [target.path]: target } }))
  const snapshot = signed(new Snapshot({ ...metadata, meta: { 'targets.json': info(targets) } }))
  const timestamp = signed(new Timestamp({ ...metadata, snapshotMeta: info(snapshot) }))
  const channel = parseChannel('https://fixture.invalid', signed(root))
  const files = new Map([
    ['/metadata/timestamp.json', timestamp], ['/metadata/snapshot.json', snapshot],
    ['/metadata/targets.json', targets], ['/targets/' + target.path, content],
  ])
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const request = new URL(input)
    const data = files.get(request.pathname)
    return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 })
  })
  const profile = fixture(t)
  const offer = await checkUpdate(channel, profile, '1.0.0', undefined, 'darwin-arm64')
  assert.equal(offer.version, '1.2.0')
  assert.equal(offer.extension, 'dmg')
  assert.equal(offer.defaultName, 'MaxFoAIchat-1.2.0-darwin-arm64.dmg')
  await assert.rejects(offer.save(join(profile, 'wrong.exe')), /占用|文件名/)
  const output = join(profile, 'update.dmg')
  await offer.save(output)
  assert.deepEqual(readFileSync(output), content)
})
