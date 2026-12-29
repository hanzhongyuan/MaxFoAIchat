'use strict'

const { fork } = require('node:child_process')
const { createHash, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const { basename, isAbsolute, join, relative } = require('node:path')
const semver = require('semver')

// A new collaboration service has its own device identity, caches and master key.
// Never let a server reuse another service's local account IDs to find old data.
function serviceHome(profile, service) {
  if (!service) return join(profile, 'data')
  const url = new URL(service)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username || url.password || url.search || url.hash) throw new Error('协作服务地址无效')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  const hash = createHash('sha256').update(url.href).digest('hex')
  return join(profile, 'service-' + hash.slice(0, 32))
}

// Gate older executables before they can open the profile. A partial marker is
// a reason to repair the install, never a reason to restore an older database.
function checkVersion(profile, version) {
  if (!semver.valid(version)) throw new Error('安装版本无效')
  const dir = join(profile, 'versions')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('版本目录无效')
  for (const prior of fs.readdirSync(dir)) {
    const marker = join(dir, prior)
    const info = fs.lstatSync(marker)
    if (!semver.valid(prior) || semver.gt(prior, version) || !info.isFile() || info.nlink !== 1 ||
      info.size > 100 || fs.readFileSync(marker, 'utf8') !== 'MaxFoAIchat/1 ' + prior) {
      throw new Error('当前数据需要相同或更新的兼容安装版本')
    }
  }
  const path = join(dir, version)
  if (!fs.existsSync(path)) fs.writeFileSync(path, 'MaxFoAIchat/1 ' + version, { flag: 'wx', flush: true, mode: 0o600 })
}

// Only safeStorage ciphertext is written to disk. Never replace an unreadable or lost
// wrapping key for an existing installation with a newly generated one.
function vaultKey(home, storage, system = process.platform) {
  if (!storage.isEncryptionAvailable() || (system === 'linux' &&
    ['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))) {
    throw new Error('无法使用操作系统凭据服务，请解锁系统密钥库后重试')
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(home).isDirectory()) throw new Error('本地数据目录无效')
  const file = join(home, 'desktop.vault')
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) {
    if (fs.readdirSync(home).length) throw new Error('设备凭据缺失，请恢复原凭据，原有数据已保留')
    const key = randomBytes(32).toString('base64')
    const bytes = storage.encryptString(key)
    if (!bytes.length || storage.decryptString(bytes) !== key) throw new Error('凭据服务读写校验失败')
    fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx', flush: true })
    return key
  }
  if (info.isFile() && info.nlink === 1 && info.size > 0 && info.size < 64 * 1024) {
    try {
      const key = storage.decryptString(fs.readFileSync(file))
      const raw = Buffer.from(key, 'base64')
      if (raw.length === 32 && raw.toString('base64') === key) return key
    } catch { /* No paths, backend exceptions or key data in UI errors. */ }
  }
  throw new Error('设备凭据不可读，请使用原系统账号恢复凭据，原有数据已保留')
}

function environment(source, home, secret, vault, standalone = false) {
  const env = {}
  for (const [name, value] of Object.entries(source)) {
    if (standalone && name.toUpperCase() === 'MAXFO_CLOUD_URL') continue
    if (/^(SYSTEMROOT|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR|HOME|USERPROFILE|PATH|PATHEXT|LANG|LC_ALL|LOCALAPPDATA|APPDATA|MAXFO_CLOUD_URL|MAXFO_VECTORS_FILE|MAXFO_HARNESS_DIR)$/i.test(name)) {
      env[name] = value
    }
  }
  return {
    ...env, MAXFO_PORT: '0', ...(standalone && { MAXFO_STANDALONE: '1' }),
    MAXFO_HOME: home, MAXFO_SECRET: secret, MAXFO_VAULT_KEY: vault,
  }
}

// Electron's BoringSSL build exposes crypto.argon2 but cannot run it. Keep the
// desktop host on the same Node.js runtime as the standalone service. A packaged
// app must never look up node.exe on PATH or use a caller-provided executable.
function hostExecutable(root, packaged, devNode = process.env.npm_node_execpath) {
  const runtime = join(root, 'runtime')
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  const binary = packaged ? join(runtime, name) : devNode
  const invalid = () => new Error('本机服务运行时缺失或无效，请重新安装。开发环境请使用 npm run desktop。')
  if (typeof binary !== 'string' || !isAbsolute(binary) || /^[\\/]{2}/.test(binary) ||
      basename(binary).toLowerCase() !== name) throw invalid()
  if (packaged && !fs.lstatSync(runtime, { throwIfNoEntry: false })?.isDirectory()) throw invalid()
  const info = fs.lstatSync(binary, { throwIfNoEntry: false })
  if (!info?.isFile()) throw invalid()
  const actual = fs.realpathSync.native(binary)
  if (/^[\\/]{2}/.test(actual) || relative(binary, actual) !== '') throw invalid()
  if (packaged) {
    const stamp = join(runtime, 'node.sha256')
    const meta = fs.lstatSync(stamp, { throwIfNoEntry: false })
    if (info.nlink !== 1 || !meta?.isFile() || meta.nlink !== 1 || meta.size !== 65) throw invalid()
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    const fd = fs.openSync(actual, 'r')
    try {
      let length
      while ((length = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, length))
    } finally { fs.closeSync(fd) }
    if (fs.readFileSync(stamp, 'utf8') !== hash.digest('hex') + '\n') throw invalid()
  }
  return actual
}

// A ready announcement is a capability boundary: pin a literal private loopback origin.
function readyOrigin(line) {
  let ready
  try { ready = JSON.parse(line) } catch { return }
  if (ready?.type !== 'ready') return
  if (typeof ready.url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(ready.url)) {
    throw new Error('本机服务地址无效')
  }
  const parsed = new URL(ready.url)
  if (!parsed.port || Number(parsed.port) < 1024) throw new Error('本机服务端口无效')
  return parsed.origin
}

// Give the runtime its full 20-second drain plus 5-second forced-stop grace period.
function launchHost({ root, home, key, executable, standalone = false, startupMs = 45000, stopMs = 30000 }) {
  if (process.versions.electron) executable = hostExecutable(root, require('electron').app.isPackaged)
  else executable ??= process.execPath
  const secret = randomBytes(32).toString('base64url')
  const child = fork(join(root, 'src', 'host', 'main.ts'), [], {
    cwd: root, execPath: executable, execArgv: [], windowsHide: true,
    env: environment(process.env, home, secret, key, standalone),
    stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
  })
  let guard, closing
  const exited = new Promise(resolve => {
    child.once('error', () => { if (!child.pid) resolve({ code: null, signal: null }) })
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const ready = new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => finish(new Error('本机服务启动超时')), startupMs)
    function finish(error, origin) {
      clearTimeout(timer)
      child.stdout.off('data', read)
      if (error) return reject(error)
      if (closing || !child.connected) return reject(new Error('本机服务已结束'))
      try {
        const { watchHost } = require('../src/kernel/assembly/watchdog.ts')
        guard = watchHost(child)
        resolve({ origin, secret })
      } catch { reject(new Error('本机服务心跳检查初始化失败')) }
    }
    function read(chunk) {
      buffer += chunk
      if (buffer.length > 65536) return finish(new Error('启动应答过长'))
      let end
      while ((end = buffer.indexOf('\n')) !== -1) {
        try {
          const origin = readyOrigin(buffer.slice(0, end))
          if (origin) return finish(null, origin)
        } catch { return finish(new Error('本机服务地址无效')) }
        buffer = buffer.slice(end + 1)
      }
    }
    child.stdout.setEncoding('utf8').on('data', read)
    exited.then(({ code }) => {
      if (code === 78) return finish(Object.assign(new Error('Harness 部件配置无效'), { code: 'MAXFO_HARNESS_DIR' }))
      finish(new Error('本机服务提前退出，请检查数据目录与运行环境'))
    })
  })

  function close() {
    if (closing) return closing
    guard?.close()
    if (child.connected) child.send({ type: 'shutdown' }, () => {})
    const timer = setTimeout(() => child.kill(), stopMs)
    closing = exited.finally(() => clearTimeout(timer))
    return closing
  }
  return { ready, close, exited, probe: async () => !closing && !!guard && guard.probe() }
}

module.exports = { serviceHome, checkVersion, vaultKey, environment, hostExecutable, readyOrigin, launchHost }
