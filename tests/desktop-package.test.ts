import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

const { stageNode, stageWorker } = createRequire(import.meta.url)('../ops/desktop/node-runtime.mjs')
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function fixture(t: TestContext) {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(base, 'maxfo-node-'))
  t.after(() => {
    assert.equal(realpathSync.native(root), root)
    assert.equal(dirname(root), base)
    rmSync(root, { recursive: true, maxRetries: 5 })
  })
  const builder = {
    platform: 'win32', arch: 'x64', versions: {}, release: { name: 'node' },
    version: 'v24.15.0', execPath: join(root, 'node.exe'),
  }
  const notice = join(root, builder.version)
  mkdirSync(notice)
  const license = join(notice, 'LICENSE.txt')
  const manifest = join(notice, 'checksums.json')
  const record = { version: builder.version, winX64Sha256: hash('node fixture'), licenseSha256: hash('license fixture') }
  writeFileSync(manifest, JSON.stringify(record))
  writeFileSync(builder.execPath, 'node fixture')
  writeFileSync(license, 'license fixture')
  const app = () => mkdtempSync(join(root, 'app-'))
  return { root, builder, license, manifest, record, app }
}

test('打包仅复制构建进程的 Node、对应许可和摘要，清单覆盖全部三个文件', async t => {
  const { root, builder, record, app } = fixture(t)
  const target = app()
  const files = await stageNode(target, builder, root)
  const runtime = join(target, 'runtime')
  assert.deepEqual(readdirSync(runtime).sort(), ['LICENSE', 'node.exe', 'node.sha256'])
  assert.equal(readFileSync(join(runtime, 'node.exe'), 'utf8'), 'node fixture')
  assert.equal(readFileSync(join(runtime, 'LICENSE'), 'utf8'), 'license fixture')
  assert.equal(readFileSync(join(runtime, 'node.sha256'), 'utf8'), record.winX64Sha256 + '\n')
  assert.deepEqual(files.sort(), readdirSync(runtime).map(name =>
    hash(readFileSync(join(runtime, name))) + '  runtime/' + name).sort())
})

test('打包在独立 Node 目录构建工作进程管理程序，清单覆盖程序和摘要且不复用旧文件', async t => {
  const { root, builder, app } = fixture(t)
  const target = app()
  const runtime = join(target, 'runtime')
  const files = await stageNode(target, builder, root)
  files.push(...await stageWorker(target, (dir: string) => {
    assert.equal(dir, runtime)
    const binary = join(dir, 'MaxFoWorker.exe')
    writeFileSync(binary, 'worker')
    writeFileSync(join(dir, 'MaxFoWorker.sha256'), hash('worker') + '\n')
    return binary
  }))
  assert.deepEqual(readdirSync(runtime).sort(),
    ['LICENSE', 'MaxFoWorker.exe', 'MaxFoWorker.sha256', 'node.exe', 'node.sha256'])
  assert.deepEqual(files.sort(), readdirSync(runtime).map(name =>
    hash(readFileSync(join(runtime, name))) + '  runtime/' + name).sort())
  await assert.rejects(stageWorker(target, () => assert.fail('不得覆盖已生成的助手')), /覆盖/)
})

test('打包拒绝未生成程序、错位输出、空文件、缺少摘要或混入旧版摘要', async t => {
  const { root, app } = fixture(t)
  for (const fault of ['missing', 'outside', 'empty', 'unstamped', 'mismatch']) {
    const target = app()
    mkdirSync(join(target, 'runtime'))
    await assert.rejects(stageWorker(target, (dir: string) => {
      const binary = join(dir, 'MaxFoWorker.exe')
      if (fault === 'outside') return join(root, 'MaxFoWorker.exe')
      if (fault !== 'missing') writeFileSync(binary, fault === 'empty' ? '' : 'worker')
      if (fault !== 'unstamped') {
        writeFileSync(join(dir, 'MaxFoWorker.sha256'), hash(fault === 'mismatch' ? 'old' : 'worker') + '\n')
      }
      return binary
    }), /工作进程管理程序/)
  }
})

test('其他平台、旧版、预览版、Electron 与没有对应许可的构建均不能发布', async t => {
  const { root, builder, app } = fixture(t)
  for (const change of [{ platform: 'linux' }, { arch: 'arm64' }, { versions: { electron: '42.0.0' } },
    { version: 'v24.14.9' }, { version: 'v24.15.1-rc.1' }, { version: 'v25.0.0' },
    { execPath: 'node.exe' }, { execPath: '//server/share/node.exe' }]) {
    await assert.rejects(stageNode(app(), { ...builder, ...change }, root), /官方 Windows x64/)
  }
  await assert.rejects(stageNode(app(), { ...builder, version: 'v24.16.0' }, root), /缺少/)
})

test('构建拒绝运行时被替换、许可不匹配或不同版本的摘要', async t => {
  const { root, builder, app, license, manifest, record } = fixture(t)
  writeFileSync(manifest, JSON.stringify({ ...record, version: 'v24.16.0' }))
  await assert.rejects(stageNode(app(), builder, root), /版本或摘要/)
  writeFileSync(manifest, JSON.stringify(record))
  writeFileSync(license, 'incorrect license')
  await assert.rejects(stageNode(app(), builder, root), /许可与版本摘要不符/)
  writeFileSync(license, 'license fixture')
  writeFileSync(builder.execPath, 'different binary')
  await assert.rejects(stageNode(app(), builder, root), /程序与官方 Windows x64 摘要不符/)
})

test('macOS arm64 与 x64 打包分别校验对应 Node 摘要并写入可执行文件', async t => {
  for (const [arch, field] of [['arm64', 'darwinArm64Sha256'], ['x64', 'darwinX64Sha256']] as const) {
    const { root, license, manifest, record, app } = fixture(t)
    const nodeBin = join(root, 'node-' + arch)
    mkdirSync(nodeBin)
    const execPath = join(nodeBin, 'node')
    writeFileSync(execPath, 'mac node ' + arch)
    const expected = hash('mac node ' + arch)
    writeFileSync(manifest, JSON.stringify({ ...record, [field]: expected }))
    const builder = {
      platform: 'darwin', arch, versions: {}, release: { name: 'node' },
      version: 'v24.15.0', execPath,
    }
    const target = app()
    const files = await stageNode(target, builder, root)
    const runtime = join(target, 'runtime')
    assert.deepEqual(readdirSync(runtime).sort(), ['LICENSE', 'node', 'node.sha256'])
    assert.equal(readFileSync(join(runtime, 'node'), 'utf8'), 'mac node ' + arch)
    assert.equal(readFileSync(join(runtime, 'node.sha256'), 'utf8'), expected + '\n')
    assert.deepEqual(files.sort(), readdirSync(runtime).map(name =>
      hash(readFileSync(join(runtime, name))) + '  runtime/' + name).sort())
    writeFileSync(execPath, 'tampered')
    await assert.rejects(stageNode(app(), builder, root), /摘要不符/)
    writeFileSync(license, 'license fixture')
  }
})

test('离线 Node.js 许可副本与记录的字节摘要一致', () => {
  const root = join(import.meta.dirname, '../ops/desktop/node')
  const versions = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
  assert.ok(versions.length > 0)
  for (const { name } of versions) {
    const pin = JSON.parse(readFileSync(join(root, name, 'checksums.json'), 'utf8'))
    assert.equal(pin.version, name)
    assert.match(pin.winX64Sha256, /^[a-f0-9]{64}$/)
    assert.match(pin.darwinArm64Sha256, /^[a-f0-9]{64}$/)
    assert.match(pin.darwinX64Sha256, /^[a-f0-9]{64}$/)
    const bytes = readFileSync(join(root, name, 'LICENSE.txt'))
    assert.equal(hash(bytes), pin.licenseSha256)
    assert.match(bytes.toString('utf8'), /^Node\.js is licensed for use as follows:/)
  }
})
