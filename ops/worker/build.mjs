import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

const sources = ['Windows.cs', 'Worker.cs'].map(file => join(import.meta.dirname, file))
const cache = resolve(import.meta.dirname, '../../.cache')
const binary = 'MaxFoWorker.exe'
const stamp = 'MaxFoWorker.sha256'
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')

function directory(dir) {
  if (!isAbsolute(dir) || !lstatSync(dir).isDirectory() || relative(dir, realpathSync.native(dir))) {
    throw new Error('工作进程构建需要本地绝对目录')
  }
}

function compile(dir, files) {
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const output = join(dir, binary)
  const result = spawnSync(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+',
    '/codepage:65001', '/out:' + output, ...files], { windowsHide: true, cwd: dir, stdio: 'inherit' })
  if (result.status !== 0) throw result.error || new Error('Windows 工作进程启动器编译失败')
  writeFileSync(join(dir, stamp), hash(output) + '\n', { flag: 'wx' })
}

function build(destination, probe) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('启动器只支持 Windows x64')
  const development = destination === undefined
  let parent = destination
  if (development) {
    // Publish both files together. Concurrent test processes may race to build
    // the same revision, and earlier revisions may still be in use on Windows.
    parent = join(cache, 'worker')
    for (const dir of [cache, parent]) {
      mkdirSync(dir, { recursive: true })
      directory(dir)
    }
    const version = createHash('sha256').update([import.meta.filename, ...sources].map(hash).join('')).digest('hex')
    destination = join(parent, version)
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      directory(destination)
      return join(destination, binary)
    }
  } else directory(destination)

  // The Framework compiler also writes intermediate files next to its output.
  // A deeply nested, redirected Store temp path can exceed its path limit in
  // resources/app/runtime. Keep packaging builds at the temp root instead.
  const scratch = mkdtempSync(join(development ? parent : realpathSync.native(tmpdir()), 'w-'))
  let published = false
  try {
    compile(scratch, probe ? [...sources, join(import.meta.dirname, 'Probe.cs')] : sources)
    if (development) {
      try {
        renameSync(scratch, destination)
        published = true
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error
        directory(destination)
      }
    } else {
      for (const file of [binary, stamp]) {
        copyFileSync(join(scratch, file), join(destination, file), constants.COPYFILE_EXCL)
      }
    }
    return join(destination, binary)
  } finally {
    if (!published) {
      for (const file of [binary, stamp]) {
        try { unlinkSync(join(scratch, file)) } catch (error) { if (error.code !== 'ENOENT') throw error }
      }
      rmdirSync(scratch)
    }
  }
}

export function buildWorker(directory) { return build(directory, false) }
export function buildWorkerProbe(directory) {
  if (!directory) throw new Error('请指定独立的测试目录')
  return build(directory, true)
}

if (import.meta.main) console.log(buildWorker())
