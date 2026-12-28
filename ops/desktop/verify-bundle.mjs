// Usage: node ops/desktop/verify-bundle.mjs <local build directory or its portable ZIP>
// Only run trusted local builds. Adjacent checksums detect mix-ups, not the publisher.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { digest } from './node-runtime.mjs'
import { sessionEnvironment } from './verify-session.mjs'
import { verifyWorker } from './verify-worker.mjs'

const prefix = 'MaxFo 便携验收-'
const manifestName = 'release-manifest.json'
const usage = '用法 node ops/desktop/verify-bundle.mjs <本地构建输出目录或便携 ZIP 路径>'

function checksums(text) {
  const result = new Map()
  if (!text) return result
  for (const row of text.trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(row)
    assert.ok(match && !result.has(match[2]), '摘要记录无效或重复')
    result.set(match[2], match[1])
  }
  return result
}

function file(path) {
  assert.ok(lstatSync(path, { throwIfNoEntry: false })?.isFile(), '缺少普通文件 ' + basename(path))
  return path
}

export async function readBundle(input) {
  assert.ok(input && !/^[\\/]{2}/.test(input), usage)
  const path = resolve(input)
  const isFile = lstatSync(path).isFile()
  const dir = isFile ? dirname(path) : path
  assert.ok(lstatSync(dir).isDirectory(), usage)
  const sums = checksums(readFileSync(file(join(dir, 'SHA256SUMS.txt')), 'utf8'))
  const bytes = readFileSync(file(join(dir, manifestName)))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sums.get(manifestName), '构建清单摘要不符')
  const manifest = JSON.parse(bytes)
  assert.ok(manifest.product === 'maxfoaichat' && manifest.platform === 'win32-x64' &&
    /^\d+\.\d+\.\d+$/.test(manifest.version) && /^v24\.\d+\.\d+$/.test(manifest.hostNode) &&
    Number(manifest.hostNode.split('.')[1]) >= 15 && Array.isArray(manifest.files), '构建清单与桌面版不符')
  const name = 'MaxFoAIchat-' + manifest.version + '-win-x64.zip'
  assert.ok(!isFile || basename(path) === name, '请指定该构建的便携 ZIP')
  const archive = file(join(dir, name))
  assert.equal(await digest(archive), sums.get(name), '便携 ZIP 摘要不符')
  return { archive, manifest }
}

export async function checkImage(tree, manifest) {
  const root = join(tree, 'resources', 'app')
  for (const entry of readdirSync(tree, { recursive: true, withFileTypes: true })) {
    assert.ok(entry.isDirectory() || entry.isFile(), '便携包内不允许目录链接或特殊文件')
  }
  const meta = JSON.parse(readFileSync(file(join(root, 'package.json')), 'utf8'))
  assert.ok(meta.name === manifest.product && meta.version === manifest.version &&
    meta.main === 'desktop/main.cjs' && meta.type === 'module', '包内入口或版本与清单不符')
  assert.ok(!existsSync(join(tree, 'resources', 'app.asar')), '存在可能覆盖桌面入口的 app.asar')
  for (const name of ['update-source.json', 'trusted-root.json']) {
    assert.equal(existsSync(join(root, 'desktop', name)), manifest.updates, '包内更新配置与清单不符')
  }
  const sums = checksums(manifest.files.join('\n'))
  for (const name of [meta.main, 'desktop/host.cjs', 'desktop/preload.cjs', 'desktop/policy.cjs',
    'src/host/main.ts', 'src/kernel/rpc/launcher.ts', 'src/kernel/rpc/worker-job.ts', 'dist/index.html',
    'runtime/node.exe', 'runtime/LICENSE', 'runtime/node.sha256', 'runtime/MaxFoWorker.exe', 'runtime/MaxFoWorker.sha256']) {
    assert.ok(sums.has(name), '清单缺少 ' + name)
  }
  for (const [name, hash] of sums) {
    assert.ok(/^(desktop|src|dist|runtime)\//.test(name) && !/[\\:]/.test(name) &&
      !name.split('/').some(part => !part || part === '.' || part === '..'), '清单路径无效')
    assert.equal(await digest(file(join(root, name))), hash, '包内摘要不符 ' + name)
  }
  const worker = lstatSync(join(root, 'runtime', 'MaxFoWorker.exe'))
  const stamp = join(root, 'runtime', 'MaxFoWorker.sha256')
  assert.ok(worker.size > 0 && worker.size <= 1024 * 1024 && lstatSync(stamp).size === 65 &&
    readFileSync(stamp, 'utf8') === sums.get('runtime/MaxFoWorker.exe') + '\n', '工作进程管理程序或摘要不符')
  // Compare against the repository's offline pins, independently of the build's own stamp.
  const pin = JSON.parse(readFileSync(join(import.meta.dirname, 'node', manifest.hostNode, 'checksums.json'), 'utf8'))
  assert.ok(pin.version === manifest.hostNode && sums.get('runtime/node.exe') === pin.winX64Sha256 &&
    sums.get('runtime/LICENSE') === pin.licenseSha256 &&
    readFileSync(join(root, 'runtime', 'node.sha256'), 'utf8') === pin.winX64Sha256 + '\n',
    '包内 Node.js、许可或校验文件与离线记录不符')
  return { root, meta }
}

// This function runs inside the actual packaged page. Do not log page content,
// passwords, recovery material, API responses or exception stacks from the renderer.
async function exercise(register, password) {
  const get = selector => document.querySelector(selector)
  const username = '便携验收'
  async function wait(check) {
    const until = Date.now() + 25000
    while (Date.now() < until) {
      const value = check()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    throw Error('timeout')
  }
  async function click(label, scope = '') {
    const button = await wait(() => [...document.querySelectorAll(scope + ' button:enabled')]
      .find(node => (node.getAttribute('aria-label') || node.textContent.trim()) === label && node.getClientRects().length))
    button.click()
  }
  async function state() {
    const response = await fetch('/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'state', input: {} }),
    })
    const { data } = await response.json()
    if (!response.ok || data.mode !== 'embedded' || data.messages.length || data.conversations.length) throw Error('state')
    return data.session
  }
  await wait(() => get('[name=password]'))
  if (window.require || window.process || document.cookie || !window.maxfoDesktop || await state()) throw Error('isolation')
  if (register) await click('注册账号')
  for (const [name, value] of [['username', username], ['password', password]]) {
    const input = await wait(() => get('input[name=' + name + ']:enabled'))
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  await click(register ? '注册并登录' : '登录')
  if (register) await click('进入协作台', 'dialog[open]')
  await wait(() => get('nav .self')?.title === username && !get('dialog[open]'))
  const session = await state()
  if (!session?.accountId || session.username !== username || session.locked) throw Error('session')
  await click('设置', 'nav.rail')
  await click('账号与设备', '.mf-side')
  await click('退出登录', '.mf-settings')
  await click('退出登录', 'dialog[open]')
  await wait(() => get('[name=username]') && !get('.workspace'))
  if (await state()) throw Error('logout')
  return session.accountId
}

// A temporary bootstrap calls the original desktop/main.cjs. Substitute the
// OS integrations and update transport, keeping the production window, preload, IPC,
// packaged Node selection, account storage and quit sequence intact.
function bootstrap(require, module, __dirname, __filename, exercise) {
  const electron = require('electron')
  const { app, BrowserWindow } = electron
  const { join } = require('node:path')
  const { pathToFileURL } = require('node:url')
  const { registerHooks } = require('node:module')
  const { writeFileSync } = require('node:fs')
  const { MAXFO_CHECK_PHASE: phase, MAXFO_CHECK_PASSWORD: password, LOCALAPPDATA: base } = process.env
  delete process.env.MAXFO_CHECK_PASSWORD
  const profile = join(base, 'MaxFoAIchat')
  if (!app.isPackaged || app.getAppPath() !== __dirname || !password || !['register', 'login'].includes(phase) ||
      !process.argv.includes('--background') || !process.argv.includes('--user-data-dir=' + profile)) return app.exit(1)
  app.disableHardwareAcceleration()
  // Configured builds still parse their bundled channel but never contact it.
  require('./desktop/updates.cjs').checkUpdate = async () => null
  app.getLoginItemSettings = () => ({ openAtLogin: false })
  const fail = () => app.exit(1)
  app.setLoginItemSettings = fail
  let host, account, destroyed = false
  require('node:diagnostics_channel').channel('child_process').subscribe(({ process: child }) => {
    child.once('spawn', () => {
      if (child.spawnfile === join(__dirname, 'runtime', 'node.exe') &&
          child.spawnargs.includes(join(__dirname, 'src', 'host', 'main.ts'))) host = child
    })
  })
  async function check() {
    const [win] = BrowserWindow.getAllWindows()
    if (!host || !win || win.isVisible() || app.getPath('userData') !== profile ||
        app.getPath('sessionData') !== profile || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(win.webContents.getURL())) return fail()
    account = await win.webContents.executeJavaScript(
      '(' + exercise.toString() + ')(...' + JSON.stringify([phase === 'register', password]) + ')')
    await win.webContents.executeJavaScript('window.maxfoDesktop.quit()')
  }
  class TestTray extends require('node:events').EventEmitter {
    setContextMenu() { setImmediate(() => check().catch(fail)) }
    setToolTip() {}
    isDestroyed() { return destroyed }
    destroy() { destroyed = true }
  }
  // This disposable test key has no relationship to the user's OS vault.
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text, 'base64'),
    decryptString: bytes => bytes.toString('base64'),
  }
  module.exports = Object.create(electron, {
    Tray: { value: TestTray }, safeStorage: { value: storage },
    dialog: { value: { showErrorBox: fail, showMessageBox: fail, showMessageBoxSync: fail } },
  })
  app.once('will-quit', () => {
    if (account && destroyed && host.exitCode === 0) {
      writeFileSync(join(base, phase + '.ok'), account, { flag: 'wx' })
    }
  })
  const main = pathToFileURL(join(__dirname, 'desktop', 'main.cjs')).href
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === 'electron' && context.parentURL === main) {
        return { url: pathToFileURL(__filename).href, shortCircuit: true }
      }
      return next(name, context)
    },
  })
  try { require('./desktop/main.cjs') } finally { hook.deregister() }
}

export async function verifyBundle(input) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('此验收面向 Windows x64')
  const { archive, manifest } = await readBundle(input)
  const base = realpathSync.native(tmpdir())
  // A forgotten dependency must not be resolved from the development tree.
  for (let dir = base; ; dir = dirname(dir)) {
    assert.ok(!existsSync(join(dir, 'node_modules')), '请使用开发目录外的独立临时目录')
    if (dir === dirname(dir)) break
  }
  const scratch = mkdtempSync(join(base, prefix))
  try {
    const tree = join(scratch, '程序')
    const profile = join(scratch, '临时 用户')
    mkdirSync(tree)
    mkdirSync(profile)
    const env = sessionEnvironment(profile)
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key]
    env.Path = join(process.env.SystemRoot, 'System32')
    const options = { env, cwd: tree, windowsHide: true, timeout: 120000, encoding: 'utf8' }
    const extract = spawnSync(join(env.Path, 'tar.exe'), ['-xf', archive, '-C', tree], options)
    if (extract.error) throw extract.error
    assert.equal(extract.status, 0, '便携 ZIP 解压失败')
    const { root, meta } = await checkImage(tree, manifest)
    const executable = file(join(tree, 'MaxFoAIchat.exe'))
    const version = spawnSync(join(root, 'runtime', 'node.exe'), ['--version'], options)
    if (version.error) throw version.error
    assert.ok(version.status === 0 && version.stdout.trim() === manifest.hostNode, '包内 Node.js 版本不符')
    verifyWorker(root, profile)

    // Only the disposable copy receives a test entry point. No test hook is shipped.
    const main = 'bundle-check.cjs'
    writeFileSync(join(root, main), '(' + bootstrap.toString() +
      ')(require,module,__dirname,__filename,' + exercise.toString() + ')', { flag: 'wx' })
    assert.equal(lstatSync(join(root, 'package.json')).nlink, 1, '包内入口文件不允许硬链接')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...meta, main }))
    const userData = join(profile, 'MaxFoAIchat')
    assert.ok(!existsSync(userData), '首次启动前临时配置应为空')
    const password = randomUUID()
    for (const phase of ['register', 'login']) {
      const run = spawnSync(executable, ['--background', '--disable-error-dialogs', '--user-data-dir=' + userData], {
        ...options, env: { ...env, MAXFO_CHECK_PASSWORD: password, MAXFO_CHECK_PHASE: phase },
      })
      if (run.error) throw run.error
      assert.equal(run.status, 0, '便携版离屏验收失败 ' + phase)
      file(join(profile, phase + '.ok'))
      file(join(userData, 'data', 'embedded', 'routing.sqlite'))
      file(join(userData, 'data', 'desktop.vault'))
      file(join(userData, 'versions', manifest.version))
    }
    assert.ok(readFileSync(join(profile, 'register.ok')).equals(readFileSync(join(profile, 'login.ok'))),
      '冷启动后登录的账号不一致')
    return { version: manifest.version, node: manifest.hostNode }
  } finally {
    assert.ok(realpathSync.native(scratch) === scratch && dirname(scratch) === base && basename(scratch).startsWith(prefix))
    rmSync(scratch, { recursive: true, maxRetries: 8 })
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error(usage)
  verifyBundle(process.argv[2]).then(({ version, node }) => {
    console.log('便携版 ' + version + ' 与包内 Node.js ' + node + ' 通过中文空格路径、工作进程启动与回收、首次注册、冷启动重登、注销和正常退出验收')
  }).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
