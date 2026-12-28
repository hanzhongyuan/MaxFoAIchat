import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { iconBitmap } from '../../desktop/icon.cjs'
import { deployment } from '../../desktop/deployment.cjs'
import { parseChannel } from '../../desktop/updates.cjs'
import { buildWorker } from '../worker/build.mjs'
import { digest, stageNode, stageWorker } from './node-runtime.mjs'
import { checkImage, verifyBundle } from './verify-bundle.mjs'
import { verifyRuntime } from './verify.mjs'

const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '../..')
const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const runtime = dirname(require('electron'))
const version = meta.version
const architecture = process.arch
const args = process.argv.slice(2)
const cloud = args.filter(arg => arg.startsWith('--cloud-url='))
if (cloud.length > 1 || args.some(arg => !['--check', '--check-bundle'].includes(arg) && !cloud.includes(arg))) {
  throw new Error('打包参数无效，请使用 --cloud-url=https://chat.example.com')
}
const target = deployment(root, cloud.length ? { maxfoCloudUrl: cloud[0].slice('--cloud-url='.length) } : {})
const service = target.fixed ? { maxfoCloudUrl: target.endpoint } : {}
if (process.platform !== 'win32' || architecture !== 'x64') throw new Error('本脚本只构建 Windows x64')
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('安装包需要三段式数字版本')
const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
const compiler = join(framework, 'csc.exe')
// Stage outside the checkout so Node cannot accidentally resolve a missing
// packaged dependency from the repository's own node_modules during verification.
const temporary = realpathSync(tmpdir())
const scratch = mkdtempSync(join(temporary, 'maxfo-build-'))
const tree = join(scratch, 'app')
const app = join(tree, 'resources', 'app')
const number = 'MaxFoAIchat-' + version + '-win-x64'
const verifyPortable = process.argv.includes('--check-bundle')
const verifyOnly = verifyPortable || process.argv.includes('--check')

function run(file, args) {
  const result = spawnSync(file, args, { windowsHide: true, cwd: scratch, stdio: 'inherit' })
  if (result.status !== 0) throw result.error || new Error('安装包构建或校验失败 ' + result.status)
}

function compile(target, files, options = []) {
  run(compiler, ['/nologo', '/optimize+', '/platform:x64', '/codepage:65001',
    '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll',
    '/out:' + target, ...options, ...files])
}

function copy(src, dest) {
  if (!lstatSync(src).isFile()) throw new Error('文件类型不允许 ' + src)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest, constants.COPYFILE_EXCL)
}

function copyTree(source, dest, include, prefix = '') {
  if (!lstatSync(source).isDirectory()) throw new Error('不能打包目录链接 ' + source)
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const name = prefix + entry.name
    if (entry.name.startsWith('.') || !include(name, entry)) continue
    const from = join(source, entry.name)
    const to = join(dest, entry.name)
    if (entry.isDirectory()) copyTree(from, to, include, name + '/')
    else copy(from, to)
  }
}

// Follow only dependencies in the runtime graph. A wildcard node_modules copy would
// include dev tools, build caches, Electron itself, local package manager config, etc.
const copied = new Set()
function ship(name, parent) {
  if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(name) || name.includes('..')) throw new Error('无效包名')
  let base = parent, pkg
  while (base === root || base.startsWith(root + sep)) {
    pkg = join(base, 'node_modules', name)
    if (existsSync(join(pkg, 'package.json'))) break
    if (base === root) throw new Error('缺少本地运行依赖 ' + name)
    base = dirname(base)
  }
  if (!pkg || copied.has(pkg)) return
  if (!realpathSync(pkg).startsWith(realpathSync(root) + sep)) throw new Error('运行依赖不在仓库内')
  copied.add(pkg)
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
  copyTree(pkg, join(app, relative(root, pkg)), (path, entry) =>
    entry.name !== 'node_modules' && !/^(tests?|__tests__|examples?|docs?|benchmark)\//i.test(path) &&
    !/\.(?:map|tsbuildinfo|log|pem|key|pfx)$/i.test(entry.name))
  for (const dep of Object.keys(manifest.dependencies || {})) {
    if (!manifest.optionalDependencies?.[dep]) ship(dep, pkg)
  }
}

function shipRendererNotices() {
  // Vite already bundled the UI. Carry its notices separately so thousands of
  // unused icons and compiler files are not installed alongside the renderer.
  for (const name of ['vue', 'lucide-vue-next', '@vue/shared', '@vue/runtime-core', '@vue/runtime-dom', '@vue/reactivity']) {
    const pkg = join(root, 'node_modules', name)
    const license = readdirSync(pkg).find(filename => /^licen[sc]e(?:[.].*)?$/i.test(filename))
    if (!license) throw new Error('缺少界面依赖的许可文件 ' + name)
    copy(join(pkg, license), join(tree, 'licenses', name, 'LICENSE'))
  }
}

function iconImage(n) {
  const bitmap = iconBitmap(n)
  const maskBytes = Math.ceil(n / 32) * 4 * n
  const frame = Buffer.alloc(40 + bitmap.length + maskBytes)
  frame.writeUInt32LE(40, 0)
  frame.writeUInt32LE(n, 4)
  frame.writeUInt32LE(n * 2, 8)
  frame.writeUInt16LE(1, 12)
  frame.writeUInt16LE(32, 14)
  frame.writeUInt32LE(bitmap.length, 20)
  for (let y = 0; y < n; y++) {
    bitmap.copy(frame, 40 + (n - y - 1) * n * 4, y * n * 4, (y + 1) * n * 4)
  }
  return frame
}

function writeIcon(file) {
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const header = Buffer.alloc(6 + 16 * sizes.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  const frames = sizes.map((n, i) => {
    const frame = iconImage(n)
    const start = 6 + 16 * i
    header[start] = header[start + 1] = n % 256
    header.writeUInt16LE(1, start + 4)
    header.writeUInt16LE(32, start + 6)
    header.writeUInt32LE(frame.length, start + 8)
    header.writeUInt32LE(offset, start + 12)
    offset += frame.length
    return frame
  })
  writeFileSync(file, Buffer.concat([header, ...frames]))
}

function imageFiles(base) {
  const files = []
  for (const area of ['src', 'dist', 'desktop']) {
    const dir = join(base, area)
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (file.split(sep).some(part => part.startsWith('.'))) continue
      if (area === 'desktop' && !file.endsWith('.cjs')) continue
      if (area === 'src' && !/\.(ts|mjs|cjs|json)$/.test(file)) continue
      if (area === 'dist' && !/\.(html|js|css|svg|webp|png|ico|woff2?)$/i.test(file)) continue
      const path = join(dir, file)
      if (!lstatSync(path).isFile()) continue
      const sha = createHash('sha256').update(readFileSync(path)).digest('hex')
      files.push(sha + '  ' + relative(base, path).split(sep).join('/'))
    }
  }
  return files.sort()
}

async function build() {
  const main = join(tree, 'MaxFoAIchat.exe')
  mkdirSync(app, { recursive: true })
  const runtimeFiles = await stageNode(app)
  runtimeFiles.push(...await stageWorker(app, buildWorker))
  copyTree(runtime, tree, name => name !== 'resources/default_app.asar' && name !== 'electron.exe')
  copy(join(runtime, 'electron.exe'), main)
  copyTree(join(root, 'desktop'), join(app, 'desktop'), name => name.endsWith('.cjs'))
  copyTree(join(root, 'src'), join(app, 'src'), (name, entry) => entry.isDirectory() || /\.(ts|mjs|cjs|json)$/.test(name))
  copyTree(join(root, 'dist'), join(app, 'dist'), (name, entry) => entry.isDirectory() ||
    /\.(html|js|css|svg|webp|png|ico|woff2?)$/i.test(name))
  const files = imageFiles(app)
  const snapshot = new Set(imageFiles(root))
  if (files.length !== snapshot.size || files.some(entry => !snapshot.has(entry))) {
    const copied = new Set(files)
    const drift = [...files.filter(entry => !snapshot.has(entry)), ...[...snapshot].filter(entry => !copied.has(entry))]
    throw new Error('构建期间源文件或界面资源已变化，请重新构建 ' + drift[0]?.slice(66))
  }
  files.push(...runtimeFiles)
  files.sort()
  const dependencies = await digest(join(root, 'package-lock.json'))
  const { name, description, type } = meta
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name, description, version, type, main: 'desktop/main.cjs', ...service }))
  for (const dep of Object.keys(meta.dependencies)) {
    if (dep !== 'vue' && dep !== 'lucide-vue-next') ship(dep, root)
  }
  shipRendererNotices()
  if (process.env.MAXFO_TUF_REPOSITORY || process.env.MAXFO_TUF_ROOT) {
    const rootPath = process.env.MAXFO_TUF_ROOT
    if (!rootPath || !process.env.MAXFO_TUF_REPOSITORY) throw new Error('更新仓库和受信根必须一起配置')
    const channel = parseChannel(process.env.MAXFO_TUF_REPOSITORY, readFileSync(rootPath))
    // Validate with the production TUF implementation before shipping the trust anchor.
    const metadataDir = join(scratch, 'tuf')
    mkdirSync(metadataDir)
    writeFileSync(join(metadataDir, 'root.json'), channel.rootBytes)
    const { Updater } = require('tuf-js')
    new Updater({ metadataDir, metadataBaseUrl: new URL('metadata/', channel.url).href })
    writeFileSync(join(app, 'desktop', 'trusted-root.json'), channel.rootBytes)
    writeFileSync(join(app, 'desktop', 'update-source.json'), JSON.stringify({ repository: channel.url }))
  }
  const icon = join(tree, 'MaxFoAIchat.ico')
  writeIcon(icon)
  const brand = join(scratch, 'Brand.exe')
  compile(brand, [join(import.meta.dirname, 'Brand.cs')])
  run(brand, [main, icon])
  console.log('正在用包内 Node.js ' + process.version + ' 验证工作进程管理程序、独立宿主、界面与账号登录')
  await verifyRuntime(app, true)
  const zip = join(scratch, number + '.zip')
  const builder = join(scratch, 'Compress.exe')
  compile(builder, [join(import.meta.dirname, 'Compress.cs')])
  run(builder, [tree, zip])
  const sha = await digest(zip)
  const stamp = join(scratch, 'Build.cs')
  writeFileSync(stamp, '[assembly:System.Reflection.AssemblyVersion("' + version + '.0")]\n' +
    'internal static class Build { public const string Version="' + version + '"; ' +
    'public const string Digest="' + sha + '"; ' +
    'public const string AppId="' + target.appId + '"; ' +
    'public const string Label="' + target.label.replaceAll(':', '-').slice(0, 80) + '"; }\n')
  const setup = join(scratch, number + '-Setup.exe')
  compile(setup, [join(import.meta.dirname, 'Setup.cs'), stamp], [
    ...(target.fixed ? ['/define:CLOUD_PACKAGE'] : []),
    '/target:winexe', '/win32icon:' + icon, '/win32manifest:' + join(import.meta.dirname, 'setup.manifest'),
    '/r:System.Windows.Forms.dll', '/resource:' + basename(zip) + ',Payload.zip',
  ])
  run(setup, ['--verify'])
  const signature = await digest(setup)
  const manifest = join(scratch, 'release-manifest.json')
  writeFileSync(manifest, JSON.stringify({
    product: name, version, platform: 'win32-x64', ...service, builtAt: new Date().toISOString(),
    electron: readFileSync(join(runtime, 'version'), 'utf8').trim(), buildNode: process.version, hostNode: process.version,
    packageLockSha256: dependencies, files,
    verified: ['node-runtime-sha256', 'node-license-sha256', 'worker-job-sha256', 'worker-job-launch',
      'host-heartbeat', 'reject-missing-header',
      'window-cookie', 'pre-login-state', 'register', 'logout', 'reject-wrong-password', 'login', 'host-shutdown', 'installer-payload'],
    updates: Boolean(process.env.MAXFO_TUF_REPOSITORY), signed: false,
  }, null, 2) + '\n')
  // The dry run also checks the actual manifest used by portable ZIP validation.
  await checkImage(tree, JSON.parse(readFileSync(manifest, 'utf8')))
  const artifacts = [[zip, sha], [setup, signature], [manifest, await digest(manifest)]]
  const sums = artifacts.map(([path, expected]) => expected + '  ' + basename(path)).join('\n') + '\n'
  if (verifyPortable) {
    writeFileSync(join(scratch, 'SHA256SUMS.txt'), sums, { flag: 'wx' })
    await verifyBundle(scratch)
    console.log('临时便携 ZIP 已通过中文空格路径、工作进程、对应登录模式和正常退出验收')
  }
  if (verifyOnly) {
    console.log('安装器、ZIP、发行清单、独立 Node.js 与许可、工作进程管理程序、包内注册、错误密码拒绝及重新登录已校验，本轮未生成发布目录')
    return
  }
  const folder = join(root, 'release')
  mkdirSync(folder, { recursive: true })
  if (!lstatSync(folder).isDirectory()) throw new Error('release 不能指向其他位置')
  const release = realpathSync(folder)
  const out = mkdtempSync(join(release, number + '-'))
  for (const [artifact, expected] of artifacts) {
    const dest = join(out, basename(artifact))
    copy(artifact, dest)
    if (await digest(dest) !== expected) throw new Error('输出文件校验失败 ' + basename(artifact))
  }
  writeFileSync(join(out, 'SHA256SUMS.txt'), sums)
  console.log(out)
}

try {
  await build()
} finally {
  if (dirname(realpathSync(scratch)) === temporary && /^maxfo-build-[a-zA-Z0-9]+$/.test(basename(scratch))) {
    rmSync(scratch, { recursive: true, maxRetries: 5 })
  }
}
