import { createHash } from 'node:crypto'
import { constants, copyFileSync, createReadStream, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import semver from 'semver'

export async function digest(file) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}

// Only the current builder is shipped. Never search PATH or use Electron's
// embedded Node, which cannot execute the production password hash.
export async function stageNode(app, builder = process, notices = join(import.meta.dirname, 'node')) {
  const { version, execPath } = builder
  if (builder.platform !== 'win32' || builder.arch !== 'x64' || builder.versions.electron ||
      builder.release.name !== 'node' || !/^v\d+\.\d+\.\d+$/.test(version) ||
      !semver.satisfies(version, '>=24.15.0 <25') || !isAbsolute(execPath) ||
      /^[\\/]{2}/.test(execPath) || basename(execPath).toLowerCase() !== 'node.exe') {
    throw new Error('请使用官方 Windows x64 Node.js 24.15.0 或更高的 24.x 正式版构建')
  }
  const source = join(notices, version)
  const manifest = join(source, 'checksums.json')
  const license = join(source, 'LICENSE.txt')
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory() ||
      ![manifest, license, execPath].every(path => lstatSync(path, { throwIfNoEntry: false })?.isFile())) {
    throw new Error('Node.js ' + version + ' 缺少程序、许可或官方摘要，请按 ops/desktop/README.md 准备构建文件')
  }
  const pinned = JSON.parse(readFileSync(manifest, 'utf8'))
  if (pinned.version !== version || !/^[a-f0-9]{64}$/.test(pinned.winX64Sha256) ||
      !/^[a-f0-9]{64}$/.test(pinned.licenseSha256)) throw new Error('Node.js 版本或摘要格式不符')

  const runtime = join(app, 'runtime')
  mkdirSync(runtime)
  const binary = join(runtime, 'node.exe')
  const notice = join(runtime, 'LICENSE')
  const stamp = join(runtime, 'node.sha256')
  copyFileSync(execPath, binary, constants.COPYFILE_EXCL)
  copyFileSync(license, notice, constants.COPYFILE_EXCL)
  // Hash staged bytes, so replacements during a copy cannot enter the package.
  if (await digest(binary) !== pinned.winX64Sha256) throw new Error('Node.js 程序与官方 Windows x64 摘要不符')
  if (await digest(notice) !== pinned.licenseSha256) throw new Error('Node.js 许可与版本摘要不符')
  writeFileSync(stamp, pinned.winX64Sha256 + '\n', { flag: 'wx' })
  return [
    pinned.winX64Sha256 + '  runtime/node.exe',
    pinned.licenseSha256 + '  runtime/LICENSE',
    await digest(stamp) + '  runtime/node.sha256',
  ]
}

// Build in the fresh Node runtime, never ship a developer cache or search PATH.
export async function stageWorker(app, buildWorker) {
  const runtime = join(app, 'runtime')
  const binary = join(runtime, 'MaxFoWorker.exe')
  const stamp = join(runtime, 'MaxFoWorker.sha256')
  const stat = file => lstatSync(file, { throwIfNoEntry: false })
  if (!stat(runtime)?.isDirectory() || stat(binary) || stat(stamp)) {
    throw new Error('请先准备独立 Node.js 运行时，工作进程管理程序不能覆盖已有文件')
  }
  if (buildWorker(runtime) !== binary) throw new Error('工作进程管理程序构建位置不符')
  const program = stat(binary)
  const metadata = stat(stamp)
  if (!program?.isFile() || program.nlink !== 1 || !program.size || program.size > 1024 * 1024 ||
      !metadata?.isFile() || metadata.nlink !== 1 || metadata.size !== 65) {
    throw new Error('工作进程管理程序或摘要缺失、为空或格式无效')
  }
  const hash = await digest(binary)
  const bytes = readFileSync(stamp)
  if (bytes.toString('utf8') !== hash + '\n') throw new Error('工作进程管理程序摘要不符')
  return [
    hash + '  runtime/MaxFoWorker.exe',
    createHash('sha256').update(bytes).digest('hex') + '  runtime/MaxFoWorker.sha256',
  ]
}
