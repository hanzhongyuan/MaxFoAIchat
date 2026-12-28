import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const { sessionEnvironment, verifySession } = require('../ops/desktop/verify-session.mjs')
const { hostExecutable } = require('../desktop/host.cjs')
const { prepareQuit } = require('../desktop/policy.cjs')

test('正式桌面宿主只使用安装目录内摘要匹配的独立运行时，开发环境拒绝相对路径和网络路径', t => {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(base, 'maxfo-runtime-'))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), base)
    rmSync(root, { recursive: true, maxRetries: 5 })
  })
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  const runtime = join(root, 'runtime')
  const binary = join(runtime, name)
  const stamp = join(runtime, 'node.sha256')
  const dev = join(root, name)
  writeFileSync(dev, 'dev')
  assert.equal(hostExecutable(root, false, dev), dev)
  for (const invalid of [name, '//network/share/' + name, join(root, 'electron.exe')]) {
    assert.throws(() => hostExecutable(root, false, invalid), /运行时/)
  }
  const packaged = () => hostExecutable(root, true, dev)
  assert.throws(packaged, /运行时/)
  mkdirSync(runtime)
  const bytes = Buffer.alloc(1024 * 1024 + 53, 83)
  writeFileSync(binary, bytes)
  assert.throws(packaged, /运行时/)
  const digest = createHash('sha256').update(bytes).digest('hex') + '\n'
  writeFileSync(stamp, digest)
  assert.equal(packaged(), binary)
  writeFileSync(binary, bytes.subarray(0, -1))
  assert.throws(packaged, /运行时/)
  writeFileSync(binary, bytes)
  linkSync(binary, join(root, 'linked'))
  assert.throws(packaged, /运行时/)
})

test('离屏会话检查隔离用户目录、协作服务器、词向量、宿主凭据及启动参数', () => {
  const profile = 'temporary-profile'
  const env = sessionEnvironment(profile, {
    SystemRoot: 'os', Path: 'bin', TMP: 'user', TEMP: 'user', HOME: 'user', USERPROFILE: 'user',
    APPDATA: 'user', LOCALAPPDATA: 'user', TMPDIR: 'user', MAXFO_HOME: 'user',
    MAXFO_CLOUD_URL: 'https://example.invalid', MAXFO_VECTORS_FILE: 'private', MAXFO_ADMIN_IDS: 'admin',
    MAXFO_VAULT_KEY: 'private', MAXFO_SECRET: 'private', MAXFO_CHECK_KEY: 'private',
    NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1',
  })
  assert.deepEqual(env, {
    SystemRoot: 'os', Path: 'bin', TEMP: profile, TMP: profile, TMPDIR: profile, HOME: profile,
    USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
  })
})

test('退出握手等候异步存盘，失败后可重试，切号后旧账号回调不再执行', async () => {
  const origin = 'http://127.0.0.1:12001'
  const ipc = new EventEmitter()
  const renderer = Object.assign(new EventEmitter(), {
    send(channel: string, ...args: unknown[]) { ipc.emit(channel, event, ...args) },
  })
  const webContents = {
    mainFrame: { url: origin + '/' },
    send(channel: string, ...args: unknown[]) { renderer.emit(channel, {}, ...args) },
  }
  const win = { isDestroyed: () => false, webContents }
  const event = { sender: webContents, senderFrame: webContents.mainFrame }
  type Bridge = { onBeforeQuit: (cb: () => Promise<void>) => () => void }
  let bridge!: Bridge
  runInNewContext(readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8'), {
    process: { isMainFrame: true },
    require: () => ({
      ipcRenderer: renderer,
      contextBridge: { exposeInMainWorld(_name: string, value: Bridge) { bridge = value } },
    }),
  })
  const saved: string[] = []
  const remove = bridge.onBeforeQuit(async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    saved.push('甲')
    if (saved.length === 1) throw new Error('模拟草稿写入失败')
  })
  assert.equal(await prepareQuit(win, ipc, origin), false)
  assert.deepEqual(saved, ['甲'])
  assert.equal(await prepareQuit(win, ipc, origin), true)
  remove()
  bridge.onBeforeQuit(async () => { saved.push('乙') })
  assert.equal(await prepareQuit(win, ipc, origin), true)
  assert.deepEqual(saved, ['甲', '甲', '乙'])
  assert.equal(ipc.listenerCount('desktop:quit-ready'), 0)
})

test('真实离屏 Electron · 冷启动、草稿、切号、入站提醒与正常退出', {
  skip: !['win32', 'darwin'].includes(process.platform) || process.env.MAXFO_TEST_ELECTRON !== '1'
    ? '构建界面后，设置 MAXFO_TEST_ELECTRON=1 运行完整离屏检查' : false,
}, () => verifySession())
