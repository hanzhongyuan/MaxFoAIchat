import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

const require = createRequire(import.meta.url)
const { checkEnvironment } = require('../scripts/check-environment.mjs')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

function fixture(t: TestContext) {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(base, 'maxfo-check-'))
  t.after(() => {
    assert.equal(realpathSync.native(root), root)
    assert.equal(dirname(root), base)
    rmSync(root, { recursive: true, maxRetries: 5 })
  })
  function put(path: string, data: unknown = 'fixture') {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
    return file
  }
  const packages = (names: string[]) => Object.fromEntries(names.map(name => [name, '1.0.0']))
  const pkg = {
    engines: { node: '>=24.15.0 <25' }, dependencies: packages(['pg', 'semver']),
    devDependencies: packages(['typescript', 'vue-tsc', 'vite', '@vitejs/plugin-vue', 'electron', 'playwright-core']),
  }
  const lock: Record<string, unknown> = { '': pkg }
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies,
    ...packages(['@esbuild/win32-x64', '@rollup/rollup-win32-x64-msvc']) })) {
    const meta = { name, version: '1.0.0' }
    lock['node_modules/' + name] = meta
    put('node_modules/' + name + '/package.json', meta)
  }
  put('package.json', pkg)
  put('package-lock.json', { packages: lock })
  for (const entry of ['.bin/tsc.cmd', '.bin/vue-tsc.cmd', '.bin/vite.cmd', 'vite/bin/vite.js', 'vite/dist/node/index.js',
    'playwright-core/index.mjs', 'electron/index.js',
    '@esbuild/win32-x64/esbuild.exe', '@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node', 'electron/dist/electron.exe']) {
    put('node_modules/' + entry)
  }
  put('node_modules/electron/path.txt', 'electron.exe')
  put('node_modules/electron/dist/version', '1.0.0')
  put('dist/index.html')
  put('Google/Chrome/Application/chrome.exe')
  put('Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const bin = '.cache/pgtest/node_modules/@embedded-postgres/windows-x64/native/bin/'
  for (const name of ['postgres.exe', 'pg_ctl.exe', 'initdb.exe']) put(bin + name)
  put('ops/cloud/test-postgres.mjs')
  const version = 'v24.15.0'
  const notice = 'ops/desktop/node/' + version + '/'
  put(notice + 'LICENSE.txt', 'license')
  put(notice + 'checksums.json', { version, winX64Sha256: hash('fixture'), licenseSha256: hash('license') })
  const env: NodeJS.ProcessEnv = { SystemRoot: root, PROGRAMFILES: root }
  const runtime = { env, version, arch: 'x64', platform: 'win32', release: { name: 'node' }, versions: {}, execPath: put('node.exe') }
  return { root, runtime, put, bin, notice, check: (names?: string[]) => checkEnvironment(names, root, runtime) }
}

test('独立核对四个入口，只读检查无需启动任何模拟程序', async t => {
  const { put, check, runtime, bin, notice } = fixture(t)
  assert.deepEqual((await check()).ready, { dev: true, browser: true, package: true, full: true })
  put(bin + 'postgres.exe', '')
  put(notice + 'LICENSE.txt', 'changed')
  put('node_modules/electron/dist/version', '1.0.1')
  runtime.env.MAXFO_TEST_BROWSER = join(runtime.env.SystemRoot!, 'private-missing.exe')
  const report = await check()
  assert.deepEqual(report.ready, { dev: true, browser: false, package: false, full: false })
  assert.deepEqual(report.checks.filter((item: { ok: boolean }) => !item.ok).map((item: { id: string }) => item.id),
    ['browser', 'electron', 'node-pin', 'postgres'])
  assert.ok(!JSON.stringify(report).includes('private-missing'))
})

test('开发版本范围与打包摘要分开，Vite 或类型检查缺件不阻塞 PostgreSQL 入口', async t => {
  const { put, check, runtime } = fixture(t)
  runtime.version = 'v24.14.9'
  assert.equal((await check(['dev'])).ok, false)
  runtime.version = 'v24.20.0'
  assert.deepEqual((await check(['dev', 'package'])).ready, { dev: true, package: false })
  put('node_modules/typescript/package.json', { name: 'typescript', version: '2.0.0' })
  assert.deepEqual((await check(['dev', 'browser'])).ready, { dev: false, browser: true })
  put('node_modules/@esbuild/win32-x64/esbuild.exe', '')
  assert.deepEqual((await check(['browser', 'full'])).ready, { browser: false, full: true })
  put('package-lock.json', '{')
  assert.equal((await check(['full'])).ok, false)
})

test('单项预检不读取不相关的环境变量', async t => {
  const { runtime, check } = fixture(t)
  runtime.env = new Proxy(runtime.env, {
    get(target, key: string) {
      assert.equal(key, 'SystemRoot')
      return target[key]
    },
    ownKeys: () => assert.fail('不应枚举环境变量'),
  })
  assert.deepEqual((await check(['dev'])).ready, { dev: true })
})

test('Playwright 仅识别对应版本的无头程序，浏览器测试还需已构建的页面', async t => {
  const { put, runtime, check } = fixture(t)
  runtime.env.PROGRAMFILES = undefined
  runtime.env.PLAYWRIGHT_BROWSERS_PATH = '0'
  const pw = 'node_modules/playwright-core/'
  put(pw + 'browsers.json', { browsers: [{ name: 'chromium-headless-shell', revision: '123' }] })
  assert.equal((await check(['browser'])).ok, false)
  put(pw + '.local-browsers/chromium_headless_shell-123/chrome-headless-shell-win64/chrome-headless-shell.exe')
  assert.equal((await check(['browser'])).ok, true)
  put('dist/index.html', '')
  assert.deepEqual((await check(['browser', 'package'])).ready, { browser: false, package: true })
})

test('未安装依赖时也能输出 JSON 缺项，未知选项以状态 2 退出', t => {
  const { root, put } = fixture(t)
  for (const name of ['package.json', 'package-lock.json']) put('clean/' + name, readFileSync(join(root, name), 'utf8'))
  const entry = put('clean/scripts/check-environment.mjs', readFileSync(require.resolve('../scripts/check-environment.mjs'), 'utf8'))
  const cli = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8', windowsHide: true, env: { SystemRoot: process.env.SystemRoot, MAXFO_TEST_BROWSER: join(root, 'private-missing.exe') },
  })
  const missing = cli('--browser', '--json')
  assert.equal(missing.status, 1, missing.stderr)
  assert.deepEqual(JSON.parse(missing.stdout).ready, { browser: false })
  assert.match(missing.stdout, /playwright-core/)
  assert.ok(!missing.stdout.includes('private-missing'))
  const result = cli('--typo')
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--dev/)
})

test('macOS 环境预检识别 Electron.app、macOS 原生编译依赖与 Node 摘要', async t => {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(base, 'maxfo-check-mac-'))
  t.after(() => {
    assert.equal(realpathSync.native(root), root)
    assert.equal(dirname(root), base)
    rmSync(root, { recursive: true, maxRetries: 5 })
  })
  function put(path: string, data: unknown = 'fixture') {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
    return file
  }
  const packages = (names: string[]) => Object.fromEntries(names.map(name => [name, '1.0.0']))
  const pkg = {
    engines: { node: '>=24.15.0 <25' }, dependencies: packages(['pg', 'semver']),
    devDependencies: packages(['typescript', 'vue-tsc', 'vite', '@vitejs/plugin-vue', 'electron', 'playwright-core']),
  }
  const lock: Record<string, unknown> = { '': pkg }
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies,
    ...packages(['@esbuild/darwin-arm64', '@rollup/rollup-darwin-arm64']) })) {
    const meta = { name, version: '1.0.0' }
    lock['node_modules/' + name] = meta
    put('node_modules/' + name + '/package.json', meta)
  }
  put('package.json', pkg)
  put('package-lock.json', { packages: lock })
  for (const entry of ['.bin/tsc', '.bin/vue-tsc', '.bin/vite', 'vite/bin/vite.js', 'vite/dist/node/index.js',
    'playwright-core/index.mjs', 'electron/index.js',
    '@esbuild/darwin-arm64/bin/esbuild', '@rollup/rollup-darwin-arm64/rollup.darwin-arm64.node',
    'electron/dist/Electron.app/Contents/MacOS/Electron']) {
    put('node_modules/' + entry)
  }
  put('node_modules/electron/path.txt', 'Electron.app/Contents/MacOS/Electron')
  put('node_modules/electron/dist/version', '1.0.0')
  const version = 'v24.19.0'
  put('ops/desktop/node/' + version + '/LICENSE.txt', 'license')
  put('ops/desktop/node/' + version + '/checksums.json', {
    version, winX64Sha256: hash('win'), darwinArm64Sha256: hash('mac-node'), licenseSha256: hash('license'),
  })
  const runtime = {
    env: {}, version, arch: 'arm64', platform: 'darwin', release: { name: 'node' }, versions: {},
    execPath: put('node', 'mac-node'),
  }
  const report = await checkEnvironment(['dev', 'package'], root, runtime)
  assert.equal(report.ready.dev, true)
  const expectedMacTools = process.platform === 'darwin'
  assert.equal(report.ready.package, expectedMacTools)
  assert.equal(report.checks.find((item: { id: string }) => item.id === 'electron')?.ok, true)
  assert.equal(report.checks.find((item: { id: string }) => item.id === 'node-pin')?.ok, true)
})
