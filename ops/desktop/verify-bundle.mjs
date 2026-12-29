// Usage: node ops/desktop/verify-bundle.mjs <local build directory or its portable ZIP>
// Only run trusted local builds. Adjacent checksums detect mix-ups, not the publisher.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { digest, NODE_TARGETS } from './node-runtime.mjs'
import { deployment, pinnedOrigin } from '../../desktop/deployment.cjs'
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

function archiveName(manifest) {
  if (manifest.platform === 'win32-x64') return 'MaxFoAIchat-' + manifest.version + '-win-x64.zip'
  if (manifest.platform === 'darwin-arm64' || manifest.platform === 'darwin-x64') {
    return 'MaxFoAIchat-' + manifest.version + '-' + manifest.platform + '.zip'
  }
  assert.fail('构建清单与桌面版不符')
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
  assert.ok(manifest.product === 'maxfoaichat' && Object.hasOwn(NODE_TARGETS, manifest.platform) &&
    /^\d+\.\d+\.\d+$/.test(manifest.version) && /^v24\.\d+\.\d+$/.test(manifest.hostNode) &&
    Number(manifest.hostNode.split('.')[1]) >= 15 && Array.isArray(manifest.files), '构建清单与桌面版不符')
  const name = archiveName(manifest)
  assert.ok(!isFile || basename(path) === name, '请指定该构建的便携 ZIP')
  const archive = file(join(dir, name))
  assert.equal(await digest(archive), sums.get(name), '便携 ZIP 摘要不符')
  return { archive, manifest }
}

export async function checkImage(tree, manifest) {
  const spec = NODE_TARGETS[manifest.platform]
  assert.ok(spec, '构建清单与桌面版不符')
  const isMac = spec.platform === 'darwin'
  const isWin = spec.platform === 'win32'
  const root = isMac ? join(tree, 'Contents', 'Resources', 'app') : join(tree, 'resources', 'app')
  const realTree = realpathSync.native(tree)
  const frameworksPrefix = 'Contents/Frameworks/'
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.isFile()) continue
      const rel = relative(tree, full).split(sep).join('/')
      if (isMac && entry.isSymbolicLink() && rel.startsWith(frameworksPrefix)) {
        const resolved = realpathSync.native(full)
        assert.ok(resolved === realTree || resolved.startsWith(realTree + sep), '便携包内不允许越界链接')
        continue
      }
      assert.fail('便携包内不允许目录链接或特殊文件')
    }
  }
  walk(tree)
  const meta = JSON.parse(readFileSync(file(join(root, 'package.json')), 'utf8'))
  assert.ok(meta.name === manifest.product && meta.version === manifest.version &&
    meta.main === 'desktop/main.cjs' && meta.type === 'module', '包内入口或版本与清单不符')
  assert.ok(meta.maxfoCloudUrl === manifest.maxfoCloudUrl &&
    (meta.maxfoCloudUrl === undefined || pinnedOrigin(meta.maxfoCloudUrl) === meta.maxfoCloudUrl), '包内服务地址与清单不符')
  const resourcesDir = isMac ? join(tree, 'Contents', 'Resources') : join(tree, 'resources')
  assert.ok(!existsSync(join(resourcesDir, 'app.asar')), '存在可能覆盖桌面入口的 app.asar')
  if (isMac) {
    assert.ok(!existsSync(join(resourcesDir, 'default_app.asar')), '存在未移除的 default_app.asar')
    file(join(tree, 'Contents', 'Info.plist'))
    file(join(tree, 'Contents', 'MacOS', 'MaxFoAIchat'))
    file(join(resourcesDir, 'MaxFoAI.icns'))
  }
  for (const name of ['update-source.json', 'trusted-root.json']) {
    assert.equal(existsSync(join(root, 'desktop', name)), manifest.updates, '包内更新配置与清单不符')
  }
  const sums = checksums(manifest.files.join('\n'))
  const nodeRel = 'runtime/' + spec.binary
  const required = [
    meta.main, 'desktop/host.cjs', 'desktop/preload.cjs', 'desktop/policy.cjs',
    'src/host/main.ts', 'src/kernel/rpc/launcher.ts', 'src/kernel/rpc/worker-job.ts', 'dist/index.html',
    nodeRel, 'runtime/LICENSE', 'runtime/node.sha256',
    ...(isWin ? ['runtime/MaxFoWorker.exe', 'runtime/MaxFoWorker.sha256'] : []),
  ]
  for (const name of required) {
    assert.ok(sums.has(name), '清单缺少 ' + name)
  }
  for (const [name, hash] of sums) {
    assert.ok(/^(desktop|src|dist|runtime)\//.test(name) && !/[\\:]/.test(name) &&
      !name.split('/').some(part => !part || part === '.' || part === '..'), '清单路径无效')
    assert.equal(await digest(file(join(root, name))), hash, '包内摘要不符 ' + name)
  }
  if (isWin) {
    const worker = lstatSync(join(root, 'runtime', 'MaxFoWorker.exe'))
    const stamp = join(root, 'runtime', 'MaxFoWorker.sha256')
    assert.ok(worker.size > 0 && worker.size <= 1024 * 1024 && lstatSync(stamp).size === 65 &&
      readFileSync(stamp, 'utf8') === sums.get('runtime/MaxFoWorker.exe') + '\n', '工作进程管理程序或摘要不符')
  }
  // Compare against the repository's offline pins, independently of the build's own stamp.
  const pin = JSON.parse(readFileSync(join(import.meta.dirname, 'node', manifest.hostNode, 'checksums.json'), 'utf8'))
  const expectedNodeSha = pin[spec.checksumField]
  assert.ok(pin.version === manifest.hostNode && expectedNodeSha && sums.get(nodeRel) === expectedNodeSha &&
    sums.get('runtime/LICENSE') === pin.licenseSha256 &&
    readFileSync(join(root, 'runtime', 'node.sha256'), 'utf8') === expectedNodeSha + '\n',
    '包内 Node.js、许可或校验文件与离线记录不符')
  return { root, meta }
}

// This function runs inside the actual packaged page. Do not log page content,
// passwords, recovery material, API responses or exception stacks from the renderer.
async function exercise(phase, password, cloud) {
  const register = phase === 'register'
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
  async function fill(selector, value) {
    const input = await wait(() => get(selector))
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  async function state(action = 'state') {
    const response = await fetch('/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, input: {} }),
    })
    const { data, error } = await response.json()
    if (action === 'records.list') {
      if (response.ok || !/请先保存模型配置/.test(error)) throw Error('missing setup guard')
      return
    }
    if (!response.ok || data.mode !== (cloud ? 'remote' : 'embedded') ||
        data.messages.length || data.conversations.length) throw Error('state')
    return data
  }
  await wait(() => get('[name=password]'))
  if (window.require || window.process || document.cookie || !window.maxfoDesktop || (await state()).session) throw Error('isolation')
  if (cloud && register) {
    await click('注册账号')
    await click('返回登录')
    await click('忘记密码？')
    await click('返回登录', 'dialog[open]')
    await wait(() => !get('dialog[open]'))
  }
  if (register) await click('注册账号')
  await fill('input[name=username]:enabled', username)
  await fill('input[name=password]:enabled', password)
  await click(register ? '注册并登录' : '登录')
  if (register && cloud) {
    await wait(() => document.querySelectorAll('dialog[open] .secret code').length === 2)
    if (get('.workspace')) throw Error('premature workspace')
    await click('继续配置模型', 'dialog[open]')
    const scope = '.model-onboarding'
    await wait(() => get(scope) && !get('dialog[open]') && window.innerWidth >= 600)
    if (get('.workspace') || !(await state()).modelSetupRequired) throw Error('model setup')
    await state('records.list')
    await click('本机 Codex', scope)
    await click('使用 API', scope)
    const save = await wait(() => get(scope + ' button[type=submit]'))
    if (!save.disabled) throw Error('missing endpoint')
    await fill(scope + ' input[type=url]', cloud + '/v1')
    await fill(scope + ' .pair input', 'fixture-local')
    await wait(() => !save.disabled)
    if (get('.workspace') || get(scope + ' input[type=password]').value ||
        !(await state()).modelSetupRequired) throw Error('unsaved model')
    await click('保存并进入', scope)
  } else if (register) await click('进入协作台', 'dialog[open]')
  await wait(() => get('nav .self')?.title === username && !get('dialog[open]'))
  const { session, modelSetupRequired, settings } = await state()
  if (!session?.accountId || session.username !== username || session.locked) throw Error('session')
  if (cloud && (get('.model-onboarding') || modelSetupRequired || settings?.model.provider !== 'local' ||
      settings.model.endpoint !== cloud + '/v1' || settings.model.model !== 'fixture-local')) throw Error('model binding')
  await click('设置', 'nav.rail')
  await click('账号与设备', '.mf-side')
  await click('退出登录', '.mf-settings')
  await click('退出登录', 'dialog[open]')
  await wait(() => get('[name=username]') && !get('.workspace'))
  if (cloud) await wait(() => window.innerWidth < 410)
  if ((await state()).session) throw Error('logout')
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
  const cloud = process.env.MAXFO_CLOUD_URL
  const meta = require('./package.json')
  if (Object.hasOwn(meta, 'maxfoCloudUrl') || (cloud && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(cloud))) return app.exit(1)
  const profile = cloud
    ? require('./desktop/deployment.cjs').deployment(join(base, 'MaxFoAIchat'), meta, cloud).profile
    : join(base, 'MaxFoAIchat')
  if (!app.isPackaged || app.getAppPath() !== __dirname || !password || !['register', 'login'].includes(phase) ||
      !process.argv.includes('--background') || !process.argv.includes('--user-data-dir=' + profile)) return app.exit(1)
  app.disableHardwareAcceleration()
  if (process.platform === 'darwin') app.dock?.hide()
  // Configured builds still parse their bundled channel but never contact it.
  require('./desktop/updates.cjs').checkUpdate = async () => null
  app.getLoginItemSettings = () => ({ openAtLogin: false })
  const fail = () => app.exit(1)
  app.setLoginItemSettings = fail
  let host, account, destroyed = false
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
  require('node:diagnostics_channel').channel('child_process').subscribe(({ process: child }) => {
    child.once('spawn', () => {
      if (child.spawnfile === join(__dirname, 'runtime', nodeName) &&
          child.spawnargs.includes(join(__dirname, 'src', 'host', 'main.ts'))) host = child
    })
  })
  async function check() {
    const [win] = BrowserWindow.getAllWindows()
    if (!host || !win || win.isVisible() || app.getPath('userData') !== profile ||
        app.getPath('sessionData') !== profile || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(win.webContents.getURL())) return fail()
    const small = () => win.getContentSize().every((n, i) => Math.abs(n - [388, 520][i]) <= 2)
    if (cloud && (!small() || process.env.MAXFO_CLOUD_URL !== cloud)) return fail()
    account = await win.webContents.executeJavaScript(
      '(' + exercise.toString() + ')(...' + JSON.stringify([phase, password, cloud]) + ')')
    if (cloud && !small()) return fail()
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

// A test account may only reach a temporary server created by this process.
// The real package and its manifest are verified before touching the disposable copy.
export function smokeConfig(userData, meta, loopback) {
  const { maxfoCloudUrl, ...copy } = meta
  if (maxfoCloudUrl !== undefined) {
    const pinned = deployment(userData, meta, 'https://ignored.example.invalid')
    assert.ok(pinned.fixed && pinned.endpoint === maxfoCloudUrl, '固定服务地址校验失败')
    assert.ok(typeof loopback === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(loopback) &&
      Number(loopback.split(':')[2]) <= 65535, '云端验收必须使用隔离回环服务')
  } else assert.equal(loopback, undefined, '单机验收不能使用云服务')
  return { copy, target: deployment(userData, copy, loopback) }
}

// Windows input methods can keep files in USERPROFILE/AppData/LocalLow
// open after Electron exits. Remove the program, vault and all test data
// first. Only a lock confined to that external cache may remain a warning.
async function disposeBundleTest(scratch, base) {
  assert.ok(realpathSync.native(scratch) === scratch && dirname(scratch) === base && basename(scratch).startsWith(prefix))
  let dir = scratch
  for (const child of ['临时 用户', 'AppData', 'LocalLow']) {
    if (!existsSync(dir)) break
    assert.equal(realpathSync.native(dir), dir)
    for (const item of readdirSync(dir)) {
      if (item !== child) await rm(join(dir, item), { recursive: true, maxRetries: 8 })
    }
    dir = join(dir, child)
  }
  try {
    // Node retries recursive removals at each nesting level. Once only
    // the system cache remains, do not multiply retries on a locked log.
    await rm(scratch, { recursive: true })
  } catch (error) {
    if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code) ||
        !existsSync(dir) || realpathSync.native(dir) !== dir) throw error
    // Never suppress a failure if a program, account, or other file remains.
    for (let path = dir; path !== scratch; path = dirname(path)) {
      assert.deepEqual(readdirSync(dirname(path)), [basename(path)])
    }
    console.warn('便携包与测试账号已清理，Windows 组件仍在使用临时目录中的 LocalLow 缓存。')
  }
}

export async function verifyBundle(input) {
  const currentPlatform = process.platform + '-' + process.arch
  if (!Object.hasOwn(NODE_TARGETS, currentPlatform)) throw new Error('此验收面向 Windows x64 或 macOS arm64/x64')
  const { archive, manifest } = await readBundle(input)
  assert.equal(manifest.platform, currentPlatform, '便携包平台与当前系统不符')
  const isMac = process.platform === 'darwin'
  const base = realpathSync.native(tmpdir())
  // A forgotten dependency must not be resolved from the development tree.
  for (let dir = base; ; dir = dirname(dir)) {
    assert.ok(!existsSync(join(dir, 'node_modules')), '请使用开发目录外的独立临时目录')
    if (dir === dirname(dir)) break
  }
  const scratch = mkdtempSync(join(base, prefix))
  let cloud, db
  try {
    const tree = join(scratch, '程序')
    const profile = join(scratch, '临时 用户')
    mkdirSync(tree)
    mkdirSync(profile)
    const env = sessionEnvironment(profile)
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key]
    if (isMac) env.PATH = '/usr/bin:/bin'
    else env.Path = join(process.env.SystemRoot, 'System32')
    const options = { env, cwd: tree, windowsHide: true, timeout: 120000, encoding: 'utf8' }
    const extract = isMac
      ? spawnSync('/usr/bin/ditto', ['-x', '-k', archive, tree], options)
      : spawnSync(join(env.Path, 'tar.exe'), ['-xf', archive, '-C', tree], options)
    if (extract.error) throw extract.error
    assert.equal(extract.status, 0, '便携 ZIP 解压失败')
    const imageRoot = isMac ? join(tree, 'MaxFoAIchat.app') : tree
    const { root, meta } = await checkImage(imageRoot, manifest)
    const executable = file(isMac ? join(imageRoot, 'Contents', 'MacOS', 'MaxFoAIchat') : join(tree, 'MaxFoAIchat.exe'))
    const nodeName = isMac ? 'node' : 'node.exe'
    const version = spawnSync(join(root, 'runtime', nodeName), ['--version'], options)
    if (version.error) throw version.error
    assert.ok(version.status === 0 && version.stdout.trim() === manifest.hostNode, '包内 Node.js 版本不符')
    verifyWorker(root, profile)

    // Only the disposable copy receives a test entry point. No test hook is shipped.
    const main = 'bundle-check.cjs'
    writeFileSync(join(root, main), '(' + bootstrap.toString() +
      ')(require,module,__dirname,__filename,' + exercise.toString() + ')', { flag: 'wx' })
    assert.equal(lstatSync(join(root, 'package.json')).nlink, 1, '包内入口文件不允许硬链接')
    const userData = join(profile, 'MaxFoAIchat')
    assert.ok(!existsSync(userData), '首次启动前临时配置应为空')
    if (meta.maxfoCloudUrl) {
      // Use the bundled implementation and a fresh in-memory database.
      // The /v1 address belongs to this same listener and has no live model.
      const bundled = file => import(pathToFileURL(join(root, 'src', file)).href)
      const { createCloud, listenCloud } = await bundled('cloud/index.ts')
      const { SqliteStore } = await bundled('kernel/store/index.ts')
      db = new SqliteStore()
      cloud = await listenCloud(createCloud(db), { host: '127.0.0.1', port: 0 })
    }
    const { copy, target } = smokeConfig(userData, meta, cloud?.url)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...copy, main }))
    if (cloud) env.MAXFO_CLOUD_URL = target.endpoint
    const password = randomUUID()
    for (const phase of ['register', 'login']) {
      // A synchronous spawn would also block the in-process test service.
      const child = spawn(executable, ['--background', '--disable-error-dialogs', '--user-data-dir=' + target.profile], {
        // An input method can briefly inherit Electron's working directory.
        // Keep its handle outside the extracted tree. The executable must
        // locate its resources independently of the working directory.
        ...options, cwd: base, stdio: 'ignore', env: { ...env, MAXFO_CHECK_PASSWORD: password, MAXFO_CHECK_PHASE: phase },
      })
      const [status] = await once(child, 'close')
      assert.equal(status, 0, '便携版离屏验收失败 ' + phase)
      file(join(profile, phase + '.ok'))
      if (cloud) assert.ok(!existsSync(join(userData, 'data')), '云端版不应初始化单机数据')
      else file(join(userData, 'data', 'embedded', 'routing.sqlite'))
      file(join(target.home, 'desktop.vault'))
      file(join(userData, 'versions', manifest.version))
    }
    assert.ok(readFileSync(join(profile, 'register.ok')).equals(readFileSync(join(profile, 'login.ok'))),
      '冷启动后登录的账号不一致')
    return { version: manifest.version, node: manifest.hostNode }
  } finally {
    await cloud?.close()
    db?.close()
    await disposeBundleTest(scratch, base)
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error(usage)
  verifyBundle(process.argv[2]).then(({ version, node }) => {
    console.log('便携版 ' + version + ' 与包内 Node.js ' + node + ' 通过中文空格路径、工作进程启动与回收、对应登录模式和正常退出验收')
  }).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
