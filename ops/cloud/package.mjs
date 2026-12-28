import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'

// Explicit inputs only, even under src/. Never walk the checkout, a data
// directory or node_modules. The packaging test checks the module graph.
const sources = {
  'cloud': 'index main',
  'cloud/auth': 'credentials email identity index recovery state',
  'cloud/chat': 'collaboration contacts envelope identity index manager messages partners project-grants ' +
    'relay-contract relay rooms scope shared types',
  'cloud/control': 'effects file-copy file-text index lease permissions recovery signature state',
  'cloud/files': 'bindings blobs index',
  'cloud/maintenance': 'archive files format http index main objects restore store types',
  'cloud/server': 'client feedback http listen mail maintenance pg-worker postgres protocol routes',
  'kernel/store': 'archive domain index writer',
  'shared': 'agent-templates file-text',
}
const assets = [
  'server-maintenance.cmd',
  'ops/cloud/README.md', 'ops/cloud/MAINTENANCE.md', 'ops/cloud/compose.yaml',
  'ops/cloud/Dockerfile', 'ops/cloud/Dockerfile.dockerignore', 'ops/cloud/maintenance.sh',
  'ops/cloud/Caddyfile.compose', 'ops/cloud/bootstrap-db.sh',
  'src/cloud/maintenance/public/index.html', 'src/cloud/maintenance/public/app.js',
  'src/cloud/maintenance/public/style.css', 'src/cloud/maintenance/public/icon.svg',
]

function checkPath(path) {
  if (/[\\:\0]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('打包需要相对路径 ' + path)
  }
}

export function readText(root, name, optional = false) {
  checkPath(name)
  let path = root, stat
  for (const part of name.split('/')) {
    path = join(path, part)
    stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && optional) return
    if (!stat) throw new Error('打包文件缺失 ' + name)
    if (stat.isSymbolicLink()) throw new Error('打包文件不能使用链接 ' + name)
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('打包需要无硬链接的普通文件 ' + name)
  const text = readFileSync(path, 'utf8')
  if (!text.trim()) throw new Error('打包文件为空 ' + name)
  return text
}

function read(root, name, optional = false) {
  return readText(root, name, optional)?.replace(/\r?\n/g, name.endsWith('.cmd') ? '\r\n' : '\n')
}

function manifests(root) {
  const { version, engines, dependencies: deps } = JSON.parse(read(root, 'package.json'))
  const lock = JSON.parse(read(root, 'package-lock.json'))
  if (!/^\d+\.\d+\.\d+$/.test(version) || lock.lockfileVersion !== 3 || lock.packages[''].version !== version) {
    throw new Error('请检查服务器版本与 npm 锁文件')
  }
  const dependencies = { nodemailer: deps.nodemailer, pg: deps.pg, ws: deps.ws }
  const name = 'maxfo-server'
  const packages = { '': { name, version, engines, dependencies } }
  // Resolve the exact locked packages, including nested and optional ones.
  function add(dep, parent) {
    let prefix = parent && parent + '/'
    while (prefix && !lock.packages[prefix + 'node_modules/' + dep]) {
      prefix = prefix.slice(0, prefix.lastIndexOf('node_modules/'))
    }
    const key = prefix + 'node_modules/' + dep
    if (packages[key]) return
    const entry = lock.packages[key]
    if (!entry?.integrity || entry.dev || !/^https:\/\/registry\.npmjs\.org\/[\w@./+-]+\.tgz$/.test(entry.resolved)) {
      throw new Error('服务器依赖需要 npm 公共仓库锁定版本 ' + dep)
    }
    packages[key] = entry
    for (const child of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) add(child, key)
  }
  for (const [dep, spec] of Object.entries(dependencies)) {
    if (!spec || lock.packages[''].dependencies[dep] !== spec) throw new Error('服务器依赖未同步 ' + dep)
    add(dep, '')
  }
  const scripts = {
    cloud: 'node src/cloud/main.ts',
    'cloud:maintenance': 'node src/cloud/maintenance/main.ts',
  }
  return {
    'package.json': { ...packages[''], private: true, type: 'module', scripts },
    'package-lock.json': { name, version, lockfileVersion: 3, requires: true, packages },
  }
}

export function buildServer(root = resolve(import.meta.dirname, '../..')) {
  const files = new Map()
  const meta = manifests(root)
  for (const [path, data] of Object.entries(meta)) files.set(path, JSON.stringify(data, null, 2) + '\n')
  for (const [dir, modules] of Object.entries(sources)) {
    for (const module of modules.split(' ')) {
      const path = 'src/' + dir + '/' + module + '.ts'
      files.set(path, read(root, path))
    }
  }
  for (const path of assets) files.set(path, read(root, path))
  const example = 'ops/cloud/Caddyfile.example'
  const caddy = read(root, example, true)
  if (caddy) files.set(example, caddy)
  files.set('.dockerignore', files.get('ops/cloud/Dockerfile.dockerignore'))
  return { version: meta['package.json'].version, files }
}

// Small ZIP32, independent of PowerShell, zip and platform-specific
// tar implementations. Fixed timestamps and POSIX paths on both build hosts.
/** @param {Map<string, string | Buffer>} files */
export function zip(files) {
  const local = [], directory = []
  let offset = 0
  for (const [path, value] of files) {
    checkPath(path)
    const name = Buffer.from(path)
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
    const compressed = deflateRawSync(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x800, 6) // UTF-8
    header.writeUInt16LE(8, 8) // DEFLATE
    header.writeUInt16LE(0x21, 12) // 1980-01-01
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(0x0314, 4) // Unix file modes
    header.copy(entry, 6, 4)
    entry.writeUInt32LE((path.endsWith('.sh') ? 0o100755 : 0o100644) * 65536, 38)
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, name)
    local.push(header, name, compressed)
    offset += header.length + name.length + compressed.length
  }
  const index = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, index, end])
}

export function writeArchive(filename, files, release = resolve(import.meta.dirname, '../../release')) {
  if (!/^[^\\/:*?"<>|\0]+\.zip$/i.test(filename)) throw new Error('请提供 ZIP 文件名')
  mkdirSync(release, { recursive: true })
  if (!lstatSync(release).isDirectory()) throw new Error('release 不能指向其他位置')
  const archive = zip(files)
  const target = join(release, filename)
  const temporary = target + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, archive, { flag: 'wx', flush: true })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
  const sha256 = createHash('sha256').update(archive).digest('hex')
  console.log(target)
  console.log('SHA-256', sha256)
  return { target, sha256 }
}

if (import.meta.main) {
  const { version, files } = buildServer()
  writeArchive('maxfo-server-' + version + '.zip', files)
}
