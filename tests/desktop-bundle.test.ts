import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

const { readBundle, checkImage, smokeConfig, verifyBundle } = createRequire(import.meta.url)('../ops/desktop/verify-bundle.mjs')
const { digest } = createRequire(import.meta.url)('../ops/desktop/node-runtime.mjs')
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

function fixture(t: TestContext) {
  const base = realpathSync.native(tmpdir())
  const folder = mkdtempSync(join(base, 'MaxFo 测试构建-'))
  t.after(() => {
    assert.equal(realpathSync.native(folder), folder)
    assert.equal(dirname(folder), base)
    rmSync(folder, { recursive: true, maxRetries: 5 })
  })
  const archive = join(folder, 'MaxFoAIchat-1.2.3-win-x64.zip')
  const manifest = join(folder, 'release-manifest.json')
  const sums = join(folder, 'SHA256SUMS.txt')
  const data = {
    product: 'maxfoaichat', version: '1.2.3', platform: 'win32-x64', hostNode: 'v24.19.0',
    files: [] as string[], updates: false,
  }
  writeFileSync(archive, 'portable fixture')
  function save() {
    writeFileSync(manifest, JSON.stringify(data))
    const rows = [archive, manifest].map(path => hash(readFileSync(path)) + '  ' + basename(path))
    writeFileSync(sums, rows.join('\r\n') + '\r\n')
  }
  save()
  return { folder, archive, manifest, sums, data, save }
}

test('便携验收按指定构建目录或 ZIP 读取，不执行安装器，也不选择同目录的其他版本', async t => {
  const { folder, archive, data } = fixture(t)
  const other = join(folder, 'MaxFoAIchat-1.2.4-win-x64.zip')
  writeFileSync(other, 'another version')
  for (const path of [folder, archive]) {
    assert.deepEqual(await readBundle(path), { archive, manifest: data })
  }
  await assert.rejects(readBundle(other), /便携 ZIP/)
  await assert.rejects(readBundle(''), /用法/)
  await assert.rejects(readBundle('//server/share'), /用法/)
})

test('便携验收在解压前拒绝摘要错配、重复记录和错误平台或运行时版本', async t => {
  const { folder, archive, manifest, sums, data, save } = fixture(t)
  const check = () => readBundle(folder)
  writeFileSync(sums, readFileSync(sums, 'utf8').repeat(2))
  await assert.rejects(check(), /重复/)
  save()
  writeFileSync(archive, 'modified')
  await assert.rejects(check(), /ZIP 摘要/)
  save()
  writeFileSync(manifest, '{}')
  await assert.rejects(check(), /清单摘要/)
  data.platform = 'linux-x64'
  save()
  await assert.rejects(check(), /桌面版不符/)
  data.platform = 'win32-x64'
  data.hostNode = 'v24.14.0'
  save()
  await assert.rejects(check(), /桌面版不符/)
})

test('便携验收拒绝缺件、目录穿越、篡改入口、更新配置错配及自行重算的非官方运行时', async t => {
  const { folder, data } = fixture(t)
  const root = join(folder, 'resources', 'app')
  mkdirSync(root, { recursive: true })
  const meta = { name: data.product, version: data.version, main: 'desktop/main.cjs', type: 'module' }
  writeFileSync(join(root, 'package.json'), JSON.stringify(meta))
  const check = () => checkImage(folder, data)
  await assert.rejects(check(), /清单缺少/)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...meta, maxfoCloudUrl: 'https://chat.example.test' }))
  await assert.rejects(check(), /服务地址/)
  writeFileSync(join(root, 'package.json'), JSON.stringify(meta))
  for (const name of [meta.main, 'desktop/preload.cjs', 'desktop/policy.cjs', 'desktop/host.cjs',
    'src/kernel/rpc/launcher.ts', 'src/kernel/rpc/worker-job.ts',
    'dist/index.html', 'src/host/main.ts', 'runtime/node.exe', 'runtime/LICENSE', 'runtime/node.sha256']) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    const text = name === 'runtime/node.sha256' ? hash('fixture') + '\n' : 'fixture'
    writeFileSync(path, text)
    data.files.push(hash(text) + '  ' + name)
  }
  await assert.rejects(check(), /清单缺少 runtime\/MaxFoWorker\.exe/)
  const worker = 'runtime/MaxFoWorker.exe'
  const stamp = 'runtime/MaxFoWorker.sha256'
  writeFileSync(join(root, worker), 'worker')
  data.files.push(hash('worker') + '  ' + worker)
  await assert.rejects(check(), /清单缺少 runtime\/MaxFoWorker\.sha256/)
  data.files.push(hash('stamp') + '  ' + stamp)
  await assert.rejects(check(), /缺少普通文件 MaxFoWorker\.sha256/)
  // Both files can match their manifest entries and still come from different builds.
  function writeStamp(contents: string) {
    const value = hash(contents) + '\n'
    writeFileSync(join(root, stamp), value)
    data.files[data.files.length - 1] = hash(value) + '  ' + stamp
  }
  writeStamp('previous')
  await assert.rejects(check(), /工作进程管理程序或摘要不符/)
  writeStamp('worker')
  await assert.rejects(check(), /离线记录/)
  data.files.unshift(hash('fixture') + '  desktop/../package.json')
  await assert.rejects(check(), /清单路径/)
  data.files.shift()
  writeFileSync(join(root, meta.main), 'modified')
  await assert.rejects(check(), /包内摘要/)
  writeFileSync(join(root, 'desktop', 'update-source.json'), '{}')
  await assert.rejects(check(), /更新配置/)
  data.updates = true
  await assert.rejects(check(), /更新配置/)
  writeFileSync(join(root, 'desktop', 'trusted-root.json'), '{}')
  await assert.rejects(check(), /包内摘要/)
  writeFileSync(join(folder, 'resources', 'app.asar'), 'another entry')
  await assert.rejects(check(), /app.asar/)
})

test('云端便携验收只给一次性副本分配隔离回环服务，正式地址不能收到测试账号', () => {
  const service = 'https://chat.example.test'
  const meta = Object.freeze({ name: 'maxfoaichat', maxfoCloudUrl: service })
  const local = 'http://127.0.0.1:38425'
  const { copy, target } = smokeConfig('temporary', meta, local)
  assert.equal(meta.maxfoCloudUrl, service)
  assert.deepEqual(copy, { name: meta.name })
  assert.equal(target.endpoint, local)
  assert.notEqual(target.home, smokeConfig('temporary', meta, 'http://127.0.0.1:38426').target.home)
  for (const bad of [undefined, '', service, 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://127.0.0.1:38425/path', 'http://127.0.0.1:38425@chat.example.test', 'http://0.0.0.0:38425']) {
    assert.throws(() => smokeConfig('temporary', meta, bad), /回环/)
  }
  assert.equal(smokeConfig('temporary', {}).target.endpoint, undefined)
  assert.throws(() => smokeConfig('temporary', {}, local), /单机/)
})

test('macOS 便携验收核对 .app 结构、框架内相对符号链接和离线 Node 摘要，拒绝越界链接和残留 default_app.asar', async t => {
  const base = realpathSync.native(tmpdir())
  const folder = mkdtempSync(join(base, 'MaxFo 测试构建-mac-'))
  t.after(() => {
    assert.equal(realpathSync.native(folder), folder)
    assert.equal(dirname(folder), base)
    rmSync(folder, { recursive: true, maxRetries: 5 })
  })
  const archive = join(folder, 'MaxFoAIchat-1.2.3-darwin-arm64.zip')
  const manifestPath = join(folder, 'release-manifest.json')
  const sums = join(folder, 'SHA256SUMS.txt')
  const data = {
    product: 'maxfoaichat', version: '1.2.3', platform: 'darwin-arm64', hostNode: 'v24.19.0',
    files: [] as string[], updates: false,
  }
  writeFileSync(archive, 'mac portable fixture')
  writeFileSync(manifestPath, JSON.stringify(data))
  writeFileSync(sums, [archive, manifestPath].map(path => hash(readFileSync(path)) + '  ' + basename(path)).join('\n') + '\n')
  assert.deepEqual(await readBundle(folder), { archive, manifest: data })

  const bundle = join(folder, 'MaxFoAIchat.app')
  const root = join(bundle, 'Contents', 'Resources', 'app')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(bundle, 'Contents', 'Frameworks', 'Demo.framework', 'Versions', 'A'), { recursive: true })
  mkdirSync(root, { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'Info.plist'), '<plist/>')
  writeFileSync(join(bundle, 'Contents', 'MacOS', 'MaxFoAIchat'), 'binary')
  writeFileSync(join(bundle, 'Contents', 'Resources', 'MaxFoAI.icns'), 'icns')
  writeFileSync(join(bundle, 'Contents', 'Frameworks', 'Demo.framework', 'Versions', 'A', 'Demo'), 'lib')
  symlinkSync('A', join(bundle, 'Contents', 'Frameworks', 'Demo.framework', 'Versions', 'Current'))
  const meta = { name: data.product, version: data.version, main: 'desktop/main.cjs', type: 'module' }
  writeFileSync(join(root, 'package.json'), JSON.stringify(meta))
  for (const name of [meta.main, 'desktop/preload.cjs', 'desktop/policy.cjs', 'desktop/host.cjs',
    'src/kernel/rpc/launcher.ts', 'src/kernel/rpc/worker-job.ts',
    'dist/index.html', 'src/host/main.ts', 'runtime/node', 'runtime/LICENSE', 'runtime/node.sha256']) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    const text = name === 'runtime/node.sha256' ? hash('fixture') + '\n' : 'fixture'
    writeFileSync(path, text)
    data.files.push(hash(text) + '  ' + name)
  }
  // Pin check should be reached once all macOS structural and manifest checks pass.
  await assert.rejects(checkImage(bundle, data), /离线记录/)
  writeFileSync(join(bundle, 'Contents', 'Resources', 'default_app.asar'), 'stale')
  await assert.rejects(checkImage(bundle, data), /default_app\.asar/)
  rmSync(join(bundle, 'Contents', 'Resources', 'default_app.asar'))
  symlinkSync(folder, join(bundle, 'Contents', 'Frameworks', 'escape'))
  await assert.rejects(checkImage(bundle, data), /越界链接/)
  rmSync(join(bundle, 'Contents', 'Frameworks', 'escape'))
  symlinkSync(join(root, 'package.json'), join(root, 'linked.json'))
  await assert.rejects(checkImage(bundle, data), /目录链接或特殊文件/)
})

test('真实便携 ZIP · 单机或隔离云端，首次模型设置、冷启动重登与退出', {
  skip: !['win32', 'darwin'].includes(process.platform) || !process.env.MAXFO_TEST_BUNDLE
    ? '将 MAXFO_TEST_BUNDLE 设为受信任的本机构建目录或便携 ZIP 路径以运行' : false,
}, async () => {
  const path = process.env.MAXFO_TEST_BUNDLE!
  const { archive, manifest } = await readBundle(path)
  const before = await digest(archive)
  assert.deepEqual(await verifyBundle(path), { version: manifest.version, node: manifest.hostNode })
  assert.equal(await digest(archive), before)
})
