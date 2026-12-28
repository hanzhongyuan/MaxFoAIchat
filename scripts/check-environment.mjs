// Only inspect local files. Importing electron can download a missing runtime.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const script = fileURLToPath(import.meta.url)
const commands = { dev: 'check', browser: 'test:browser', package: 'desktop:package', full: 'test:full' }
const all = Object.keys(commands)
const usage = 'node scripts/check-environment.mjs [--dev] [--browser] [--package] [--full] [--json]\n' +
  '默认检查全部，可组合选项。仅核对本地前置条件，不安装、不启动应用或数据库。\n' +
  all.map(name => '--' + name + '  npm run ' + commands[name]).join('\n')

function attempt(read) {
  try { return read() } catch { return undefined }
}
const local = path => path && !/^[\\/]{2}/.test(path)
const file = path => Boolean(local(path) && attempt(() => {
  const info = statSync(path)
  return info.isFile() && info.size > 0
}))
const read = path => local(path) ? attempt(() => readFileSync(path, 'utf8')) : undefined
const json = path => attempt(() => JSON.parse(read(path)))

// Match the two UI tests' launch order. Probe only known executable paths, never profiles.
function browser(root, { env, platform, arch }) {
  if (env.MAXFO_TEST_BROWSER) return file(env.MAXFO_TEST_BROWSER) ? 'MAXFO_TEST_BROWSER' : undefined
  const windows = platform === 'win32'
  const mac = platform === 'darwin'
  if (windows) {
    const dirs = [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']].filter(local)
    if (dirs.some(dir => file(join(dir, 'Google/Chrome/Application/chrome.exe')))) return 'Chrome'
    if (dirs.some(dir => file(join(dir, 'Microsoft/Edge/Application/msedge.exe')))) return 'Edge'
  } else {
    if (file(mac ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/opt/google/chrome/chrome')) return 'Chrome'
    if (file(mac ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' : '/opt/microsoft/msedge/msedge')) return 'Edge'
  }
  const pw = join(root, 'node_modules/playwright-core')
  const browsers = json(join(pw, 'browsers.json'))?.browsers
  const revision = Array.isArray(browsers) && browsers.find(b => b?.name === 'chromium-headless-shell')?.revision
  const cache = windows ? env.LOCALAPPDATA : mac ? join(homedir(), 'Library/Caches') : env.XDG_CACHE_HOME || join(homedir(), '.cache')
  const custom = env.PLAYWRIGHT_BROWSERS_PATH
  const base = custom === '0' ? join(pw, '.local-browsers') : custom || (local(cache) && join(cache, 'ms-playwright'))
  const suffix = windows ? 'win64' : (mac ? 'mac-' : 'linux-') + (arch === 'x64' ? 'x64' : 'arm64')
  if (local(base) && /^\d+$/.test(revision) && file(join(base, 'chromium_headless_shell-' + revision,
    'chrome-headless-shell-' + suffix, windows ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'))) return 'Playwright Chromium'
}

async function pinnedNode(root, runtime) {
  const { version, execPath, platform, arch } = runtime
  let spec
  try {
    const { nodeTarget } = await import('../ops/desktop/node-runtime.mjs')
    spec = nodeTarget(platform, arch)
  } catch { return false }
  if (!spec) return false
  const dir = join(root, 'ops/desktop/node', version)
  const license = join(dir, 'LICENSE.txt')
  const manifest = join(dir, 'checksums.json')
  const nameMatches = spec.platform === 'win32'
    ? basename(execPath).toLowerCase() === spec.binary
    : basename(execPath) === spec.binary
  if (!local(execPath) || !isAbsolute(execPath) || !nameMatches ||
      !attempt(() => lstatSync(dir).isDirectory() && [manifest, license, execPath].every(path => lstatSync(path).isFile()))) return false
  const pin = json(manifest)
  const expectedSha = pin?.[spec.checksumField]
  if (pin?.version !== version || !expectedSha) return false
  try {
    const { digest } = await import('../ops/desktop/node-runtime.mjs')
    return await digest(license) === pin.licenseSha256 && await digest(execPath) === expectedSha
  } catch { return false }
}

export async function checkEnvironment(targets = all, root = resolve(dirname(script), '..'), runtime = process) {
  if (!targets.length || targets.some(name => !all.includes(name))) throw new Error(usage)
  const { env, arch, platform, version } = runtime
  const windows = platform === 'win32'
  const mac = platform === 'darwin'
  const win64 = windows && arch === 'x64'
  const macSupported = mac && ['arm64', 'x64'].includes(arch)
  const checks = []
  function check(id, scopes, ok, detail) {
    const applies = scopes.filter(name => targets.includes(name))
    if (applies.length) checks.push({ id, targets: applies, ok: Boolean(ok), detail })
  }
  const pkg = json(join(root, 'package.json'))
  const lock = json(join(root, 'package-lock.json'))?.packages
  const range = pkg?.engines?.node
  // A checkout without node_modules should still identify the current supported Node line.
  const satisfies = attempt(() => createRequire(import.meta.url)('../node_modules/semver').satisfies)
  const node = runtime.release.name === 'node' && !runtime.versions.electron && /^v\d+\.\d+\.\d+$/.test(version) &&
    (satisfies ? satisfies(version, range) :
      range === '>=24.15.0 <25' && version.startsWith('v24.') && Number(version.split('.')[1]) >= 15)
  check('node', all, node, 'Node.js ' + version + '，要求 ' + (range || 'package.json engines.node') + ' 正式版')
  const aligned = range && range === lock?.['']?.engines?.node &&
    ['dependencies', 'devDependencies'].every(key => pkg[key] && isDeepStrictEqual(pkg[key], lock[''][key]))
  check('lock', all, aligned, aligned ? '直接依赖和 Node 要求与锁文件一致' :
    '请核对 package.json 和 package-lock.json 是否齐全，依赖及 Node 要求是否一致')
  const mod = (...parts) => join(root, 'node_modules', ...parts)
  const locked = name => lock?.['node_modules/' + name]?.version
  const installed = name => {
    if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(name) || name.includes('..')) return false
    const meta = json(mod(name, 'package.json'))
    return meta?.name === name && meta.version && meta.version === locked(name)
  }
  const build = ['dev', 'browser', 'package']
  const scope = { __proto__: null, electron: ['package'], 'playwright-core': ['dev', 'browser'], vite: build, '@vitejs/plugin-vue': build }
  for (const target of targets) {
    const deps = [...Object.keys(pkg?.dependencies || {}),
      ...Object.keys(pkg?.devDependencies || {}).filter(name => (scope[name] || ['dev']).includes(target))]
    const missing = deps.filter(name => !installed(name))
    check('dependencies', [target], deps.length && !missing.length, !deps.length ? '无法读取直接依赖清单' : missing.length
      ? '直接依赖缺失或版本不符，请按锁文件安装 ' + missing.join(', ') : '直接依赖与锁文件一致（' + deps.length + ' 项）')
  }
  const cli = name => file(mod('.bin', name + (windows ? '.cmd' : '')))
  if (targets.includes('dev')) check('typecheck', ['dev'], cli('tsc') && cli('vue-tsc'), 'tsc 和 vue-tsc 本地命令')
  if (build.some(name => targets.includes(name))) {
    const native = win64
      ? (installed('@esbuild/win32-x64') && file(mod('@esbuild/win32-x64/esbuild.exe')) &&
        installed('@rollup/rollup-win32-x64-msvc') && file(mod('@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node')))
      : macSupported
        ? (installed('@esbuild/darwin-' + arch) && file(mod('@esbuild/darwin-' + arch, 'bin/esbuild')) &&
          installed('@rollup/rollup-darwin-' + arch) && file(mod('@rollup/rollup-darwin-' + arch, 'rollup.darwin-' + arch + '.node')))
        : true
    const nativeLabel = win64 ? '及 Windows x64 的 esbuild、Rollup 二进制'
      : macSupported ? '及 macOS ' + arch + ' 的 esbuild、Rollup 二进制' : ''
    check('vite', build, native && cli('vite') && file(mod('vite/bin/vite.js')) && file(mod('vite/dist/node/index.js')),
      'Vite ' + (locked('vite') || '') + ' 本地入口' + nativeLabel)
  }
  if (targets.includes('browser')) {
    const found = browser(root, runtime)
    check('playwright', ['browser'], file(mod('playwright-core/index.mjs')), 'Playwright 本地入口')
    check('browser', ['browser'], found, found || (env.MAXFO_TEST_BROWSER ? 'MAXFO_TEST_BROWSER 指定的文件不可用' :
      '未找到 Chrome、Edge 或 Playwright Chromium，可用 MAXFO_TEST_BROWSER 指定本地程序'))
    check('ui', ['browser'], file(join(root, 'dist/index.html')), 'dist/index.html，缺少时先执行 npm run build')
  }
  const desktop = ['package', 'full']
  if (windows || (!mac && desktop.some(name => targets.includes(name)))) {
    check('windows', windows ? all : desktop, win64 && local(env.SystemRoot) &&
      file(join(env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')), 'Windows x64 和 .NET Framework 4.x 的 csc.exe')
  } else if (mac && targets.includes('package')) {
    check('macos', ['package'], macSupported &&
      ['/usr/bin/ditto', '/usr/bin/hdiutil', '/usr/bin/codesign', '/usr/libexec/PlistBuddy'].every(file),
      'macOS arm64/x64 及系统打包工具（ditto、hdiutil、codesign、PlistBuddy）')
  }
  if (targets.includes('package')) {
    const dist = env.ELECTRON_OVERRIDE_DIST_PATH || mod('electron/dist')
    const electron = locked('electron')
    const expectedPath = mac ? 'Electron.app/Contents/MacOS/Electron' : 'electron.exe'
    check('electron', ['package'], local(dist) && electron && file(mod('electron/index.js')) &&
      read(mod('electron/path.txt'))?.trim() === expectedPath &&
      file(join(dist, expectedPath)) && read(join(dist, 'version'))?.trim() === electron,
      'Electron ' + (electron || '') + ' 的本地入口、path.txt、程序及版本文件')
    check('node-pin', ['package'], (win64 || macSupported) && node && satisfies && await pinnedNode(root, runtime),
      '当前 Node.js 与许可证 SHA-256，见 ops/desktop/README.md')
  }
  if (targets.includes('full')) {
    const cache = join(root, '.cache')
    const bin = join(cache, 'pgtest/node_modules/@embedded-postgres/windows-x64/native/bin')
    check('postgres', ['full'], win64 && file(join(root, 'ops/cloud/test-postgres.mjs')) &&
      attempt(() => realpathSync(cache)) === cache && ['initdb.exe', 'pg_ctl.exe', 'postgres.exe'].every(name => file(join(bin, name))),
      '隔离 PostgreSQL 测试入口及 .cache/pgtest 下的 initdb、pg_ctl、postgres，见 ops/cloud/README.md')
  }
  const ready = Object.fromEntries(targets.map(name => [name, checks.every(c => !c.targets.includes(name) || c.ok)]))
  return { ok: checks.every(c => c.ok), ready, checks }
}

async function main(args) {
  if (args.includes('--help')) return console.log(usage)
  if (args.some(arg => arg !== '--json' && !all.some(name => arg === '--' + name))) {
    console.error(usage)
    process.exitCode = 2
    return
  }
  const selected = all.filter(name => args.includes('--' + name))
  const report = await checkEnvironment(selected.length ? selected : all)
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log('本地环境预检（未运行构建或测试）')
    for (const c of report.checks) console.log(c.ok ? '[OK]' : '[缺项]', c.targets.join('/'), c.detail)
    for (const [target, ok] of Object.entries(report.ready)) console.log('npm run', commands[target], ok ? '前置齐备' : '未就绪')
  }
  process.exitCode = report.ok ? 0 : 1
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === script)) void main(process.argv.slice(2))
