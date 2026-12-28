import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { test } from 'node:test'
import { crc32, inflateRawSync } from 'node:zlib'
import ts from 'typescript'

const root = join(import.meta.dirname, '..')
const script = 'ops/cloud/package.mjs'
const { buildServer, zip }: {
  buildServer(root?: string): { version: string, files: Map<string, string> }
  zip(files: Map<string, string | Buffer>): Buffer
} = createRequire(import.meta.url)('../' + script)

test('服务端包覆盖两个入口、PostgreSQL 工作线程、延迟导入和维护页，依赖沿用项目锁定版本', () => {
  const { files, version } = buildServer()
  const meta = JSON.parse(files.get('package.json')!)
  const lock = JSON.parse(files.get('package-lock.json')!)
  const project = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  assert.equal(version, project.version)
  assert.deepEqual(meta.scripts, {
    cloud: 'node src/cloud/main.ts', 'cloud:maintenance': 'node src/cloud/maintenance/main.ts',
  })
  assert.deepEqual(Object.keys(meta.dependencies).sort(), ['nodemailer', 'pg', 'ws'])
  assert.equal(meta.devDependencies, undefined)
  assert.deepEqual(lock.packages[''].dependencies, meta.dependencies)
  const keys = Object.keys(lock.packages)
  for (const key of keys) {
    const pkg = lock.packages[key]
    if (key) assert.deepEqual(pkg, project.packages[key])
    assert.ok(!pkg.dev)
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      assert.ok(keys.some(name => name.endsWith('node_modules/' + dep)), dep)
    }
  }
  const modules = new Set(['src/cloud/main.ts', 'src/cloud/maintenance/main.ts', 'src/cloud/server/pg-worker.ts'])
  for (const path of modules) {
    const source = files.get(path)
    assert.ok(source, path)
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (fileName.startsWith('.')) modules.add(posix.join(posix.dirname(path), fileName))
      else if (!fileName.startsWith('node:')) assert.ok(meta.dependencies[fileName], fileName)
    }
  }
  assert.deepEqual([...files.keys()].filter(path => path.endsWith('.ts')).sort(), [...modules].sort())
  const folder = 'src/cloud/maintenance/public/'
  const html = files.get(folder + 'index.html')
  assert.ok(html)
  const assets = new Set([folder + 'index.html'])
  for (const [, name] of html.matchAll(/(?:href|src)=["']\/([^"'?#]+)/g)) assets.add(folder + name)
  assert.deepEqual(new Set([...files.keys()].filter(path => path.startsWith(folder))), assets)
  assert.match(files.get('ops/cloud/maintenance.sh')!, /^#!\/bin\/sh\n/)
  assert.match(files.get('server-maintenance.cmd')!, /\r\n/)
  assert.ok(files.get('ops/cloud/MAINTENANCE.md'))
})

test('Compose 从解包根目录构建，Dockerfile 的复制来源齐全且覆盖所有运行文件', () => {
  const { files } = buildServer()
  const compose = files.get('ops/cloud/compose.yaml')!
  assert.match(compose, /context: \.\.\/\.\./)
  assert.match(compose, /dockerfile: ops\/cloud\/Dockerfile/)
  assert.match(compose, /127\.0\.0\.1:3790:3790/)
  assert.match(compose, /profiles: \[public\]/)
  assert.match(files.get('ops/cloud/bootstrap-db.sh')!, /CREATE ROLE maxfo LOGIN NOSUPERUSER/)
  assert.match(files.get('ops/cloud/Caddyfile.compose')!, /path \/api\/cloud \/api\/events \/healthz/)
  assert.doesNotMatch(files.get('ops/cloud/Caddyfile.compose')!, /3790|maintenance/)
  assert.equal(files.has('ops/cloud/Caddyfile'), false)
  assert.equal(files.get('.dockerignore'), files.get('ops/cloud/Dockerfile.dockerignore'))
  const copied = new Set<string>()
  for (const [, from] of files.get('ops/cloud/Dockerfile')!.matchAll(/^COPY (.+) \S+$/gm)) {
    for (const path of from.split(' ')) {
      const paths = [...files.keys()].filter(name => name === path || name.startsWith(path + '/'))
      assert.ok(paths.length, path)
      for (const name of paths) copied.add(name)
    }
  }
  assert.deepEqual(copied, new Set([...files.keys()].filter(path => /^(?:src\/|package.*\.json$)/.test(path))))
})

// Read through the ZIP central directory, as an unzip program would.
function checkZip(bytes: Buffer, expected: Map<string, string | Buffer>) {
  const end = bytes.length - 22
  assert.equal(bytes.readUInt32LE(end), 0x06054b50)
  const count = bytes.readUInt16LE(end + 10)
  let cursor = bytes.readUInt32LE(end + 16)
  assert.equal(count, expected.size)
  assert.equal(cursor + bytes.readUInt32LE(end + 12), end)
  const seen = new Set<string>()
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50)
    const length = bytes.readUInt16LE(cursor + 28)
    const path = bytes.toString('utf8', cursor + 46, cursor + 46 + length)
    assert.ok(expected.has(path) && !seen.has(path), path)
    seen.add(path)
    assert.equal(bytes.readUInt16LE(cursor + 40), path.endsWith('.sh') ? 0o100755 : 0o100644)
    const local = bytes.readUInt32LE(cursor + 42)
    assert.equal(bytes.readUInt32LE(local), 0x04034b50)
    assert.equal(bytes.readUInt16LE(local + 8), 8)
    const start = local + 30 + length
    assert.equal(bytes.toString('utf8', local + 30, start), path)
    const data = inflateRawSync(bytes.subarray(start, start + bytes.readUInt32LE(cursor + 20)))
    assert.equal(crc32(data), bytes.readUInt32LE(cursor + 16))
    const value = expected.get(path)!
    assert.ok(data.equals(typeof value === 'string' ? Buffer.from(value) : value), path)
    cursor += 46 + length
  }
  assert.equal(cursor, end)
}

test('便携包保留中文路径和二进制内容，拒绝越界及非通用路径', () => {
  const files = new Map<string, string | Buffer>([
    ['服务器/说明.txt', '使用说明'], ['runtime/node.exe', Buffer.from([0, 255, 254, 128, 17])],
  ])
  checkZip(zip(files), files)
  for (const path of ['../abc', '/abc', 'C:/abc', 'runtime\\abc', 'a/../b']) {
    assert.throws(() => zip(new Map([[path, 'data']])), /相对路径/)
  }
})

test('独立 CLI 在中文空格目录生成可重复的 ZIP，忽略私有文件和备份，拒绝链接和缺失的资源', t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-server-打包 测试-'))
  const { files, version } = buildServer()
  for (const [path, data] of files) {
    mkdirSync(dirname(join(dir.path, path)), { recursive: true })
    writeFileSync(join(dir.path, path), data)
  }
  copyFileSync(join(root, script), join(dir.path, script))
  const run = () => execFileSync(process.execPath, [join(dir.path, script)], { encoding: 'utf8' })
  const file = 'maxfo-server-' + version + '.zip'
  const target = join(dir.path, 'release', file)
  const output = run()
  const archive = readFileSync(target)
  assert.ok(output.includes(createHash('sha256').update(archive).digest('hex')))
  checkZip(archive, files)
  for (const path of ['.env', '.local/cloud/data.sqlite', '.cache/server.zip', 'node_modules/pg/index.js',
    'ops/cloud/.env', 'ops/cloud/Caddyfile', 'src/cloud/private.ts', 'src/cloud/maintenance/backup.mfb',
    'src/cloud/maintenance/public/private.js', 'src/kernel/store/key.pem']) {
    mkdirSync(dirname(join(dir.path, path)), { recursive: true })
    writeFileSync(join(dir.path, path), 'fixture')
  }
  run()
  assert.deepEqual(readFileSync(target), archive)
  assert.deepEqual(readdirSync(dirname(target)), [file])
  unlinkSync(join(dir.path, 'src/cloud/maintenance/public/app.js'))
  assert.throws(() => buildServer(dir.path), /缺失 .*app\.js/)
  const linked = join(dir.path, 'linked')
  mkdirSync(linked)
  for (const path of ['package.json', 'package-lock.json']) copyFileSync(join(dir.path, path), join(linked, path))
  try { symlinkSync(join(dir.path, 'src'), join(linked, 'src'), process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    return t.diagnostic('当前环境禁止创建目录链接，未运行目录链接分支')
  }
  assert.throws(() => buildServer(linked), /链接 src\/cloud/)
})
